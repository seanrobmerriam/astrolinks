// Server-only: reads and writes the dashboard config file.
//
// - The file is YAML so it can be edited by hand. Saves from the UI patch the
//   existing YAML document in place, so comments and key order survive.
// - Writes go to a temp file that is then renamed over the original, so a crash
//   mid-write never leaves a half-written config behind.
// - Writes are serialized within this process. Each save names the version
//   (hash of the file) it was based on, and is refused if the file changed
//   since, so two devices can't silently overwrite each other.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { Document, isMap, isScalar, isSeq, parseDocument, type Node } from "yaml";
import { defaultDashboard } from "../data/defaults";
import { parseDashboard, type DashboardData } from "./schema";

/** Absolute path of the config file. Read on each call so tests can point it at a temp folder. */
export function configPath(): string {
  return path.resolve(process.env.ASTROLINKS_CONFIG || "config/astrolinks.yaml");
}

const HEADER = ` Astrolinks dashboard config.
 Edit mode in the dashboard saves here, and you can edit this file by hand too:
 comments and ordering are kept when the dashboard saves.
 - URLs must start with http:// or https://
 - id is optional; when left out it is derived from the name, label or title
 - check: true (default) checks each service's URL automatically; with
   check: false, status is shown instead: online, degraded or offline`;

export class ConfigError extends Error {}

const isErrno = (error: unknown, code: string) => (error as NodeJS.ErrnoException | null)?.code === code;

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

function parseText(text: string, file: string): { doc: Document; data: DashboardData } {
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length > 0) {
    throw new ConfigError(`${file} is not valid YAML:\n${doc.errors[0].message}`);
  }
  const result = parseDashboard(doc.toJS());
  if (!result.ok) throw new ConfigError(`${file} has invalid values:\n${result.error}`);
  return { doc, data: result.data };
}

async function writeAtomically(file: string, contents: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, contents, "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    if (isErrno(error, "EACCES") || isErrno(error, "EPERM") || isErrno(error, "EROFS")) {
      throw new ConfigError(
        `Astrolinks can't write ${file} (${(error as NodeJS.ErrnoException).code}).\n` +
          `Make the folder writable by the user Astrolinks runs as. In Docker that is user 1000: sudo chown 1000:1000 <folder>`,
      );
    }
    throw error;
  }
}

// ---------------------------------------------------------------- backups

/** How many backups to keep, from ASTROLINKS_BACKUPS (default 10, 0 turns them off). */
export function backupLimit(): number {
  const raw = process.env.ASTROLINKS_BACKUPS?.trim();
  if (!raw) return 10;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : 10;
}

export function backupDir(file = configPath()): string {
  return path.join(path.dirname(file), "backups");
}

/** Backup names look like astrolinks.2026-12-23T03-55-00.123Z.yaml (no colons, so they work on every filesystem). */
function backupPattern(file: string) {
  const stem = path.basename(file, path.extname(file)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${stem}\\.(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.\\d{3}Z)(?:-(\\d+))?\\.yaml$`);
}

export interface BackupInfo {
  name: string;
  /** When the backup was taken (ISO 8601). */
  takenAt: string;
  sizeBytes: number;
}

/** Backups of the config file, newest first. */
export async function listBackups(file = configPath()): Promise<BackupInfo[]> {
  const dir = backupDir(file);
  const pattern = backupPattern(file);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  const backups: (BackupInfo & { order: number })[] = [];
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const [date, time] = match[1].split("T");
    const takenAt = `${date}T${time.replace(/^(\d{2})-(\d{2})-/, "$1:$2:")}`;
    const info = await stat(path.join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue;
    backups.push({ name, takenAt, sizeBytes: info.size, order: Number(match[2] ?? 1) });
  }
  return backups
    .sort((a, b) => b.takenAt.localeCompare(a.takenAt) || b.order - a.order)
    .map(({ order: _order, ...backup }) => backup);
}

/** Copies the current file into backups/. A failure stops the save, so it never happens without a safety net. */
async function backUp(file: string, now = new Date()) {
  const dir = backupDir(file);
  const stem = path.basename(file, path.extname(file));
  const stamp = now.toISOString().replace(/:/g, "-");
  try {
    await mkdir(dir, { recursive: true });
    for (let n = 1; ; n++) {
      const target = path.join(dir, `${stem}.${stamp}${n > 1 ? `-${n}` : ""}.yaml`);
      try {
        await copyFile(file, target, constants.COPYFILE_EXCL);
        return;
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new ConfigError(
      `Astrolinks can't write a backup to ${dir} (${code}), so the change wasn't saved.\n` +
        `Make the folder writable by the user Astrolinks runs as (in Docker, user 1000: sudo chown 1000:1000 <folder>), or set ASTROLINKS_BACKUPS=0 to turn backups off.`,
    );
  }
}

/** Deletes all but the newest `keep` backups. */
async function pruneBackups(file: string, keep: number) {
  const backups = await listBackups(file);
  for (const old of backups.slice(keep)) await rm(path.join(backupDir(file), old.name), { force: true });
}

function newDocument(data: DashboardData) {
  const doc = new Document(data);
  doc.commentBefore = HEADER;
  return doc;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Updates `node` to hold `value`, reusing existing nodes where possible so their
 * comments stay attached. Items in lists are matched by `id`.
 */
function patch(doc: Document, node: unknown, value: unknown): unknown {
  if (Array.isArray(value) && isSeq(node)) {
    // The parser attaches a comment above the first item to the list itself.
    // Move it onto that item so it follows the item when the list is
    // reordered, and goes away when the item is removed.
    const first = node.items[0];
    if (node.commentBefore && isMap(first)) {
      first.commentBefore = first.commentBefore ? `${node.commentBefore}\n${first.commentBefore}` : node.commentBefore;
      node.commentBefore = undefined;
    }
    const byId = new Map<unknown, Node>();
    for (const item of node.items) if (isMap(item)) byId.set(item.get("id"), item);
    node.items = value.map((entry) => {
      const existing = isPlainObject(entry) ? byId.get(entry.id) : undefined;
      return existing ? patch(doc, existing, entry) : doc.createNode(entry);
    });
    return node;
  }
  if (isPlainObject(value) && isMap(node)) {
    for (const [key, child] of Object.entries(value)) {
      const current = node.get(key, true);
      node.set(key, current === undefined ? doc.createNode(child) : patch(doc, current, child));
    }
    for (const pair of [...node.items]) {
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      if (typeof key === "string" && !(key in value)) node.delete(key);
    }
    return node;
  }
  if (isScalar(node) && (value === null || typeof value !== "object")) {
    node.value = value;
    return node;
  }
  return doc.createNode(value);
}

/**
 * Writes the ids that parseDashboard derived (for entries written without an
 * `id`, or with a duplicate one) into the matching YAML nodes. Without this,
 * patch() could not match those entries and would replace them, dropping
 * their comments. Lists keep their order through parsing, so index i in the
 * file is index i in `parsed`.
 */
function stampIds(doc: Document, parsed: DashboardData) {
  const stamp = (seq: unknown, items: { id: string }[]) => {
    if (!isSeq(seq)) return;
    seq.items.forEach((node, i) => {
      const id = items[i]?.id;
      if (!isMap(node) || id === undefined || node.get("id") === id) return;
      if (node.has("id")) node.set("id", id);
      else node.items.unshift(doc.createPair("id", id));
    });
  };
  stamp(doc.get("services", true), parsed.services);
  const groups = doc.get("bookmarkGroups", true);
  stamp(groups, parsed.bookmarkGroups);
  if (isSeq(groups)) {
    groups.items.forEach((group, i) => {
      const links = parsed.bookmarkGroups[i]?.links;
      if (isMap(group) && links) stamp(group.get("links", true), links);
    });
  }
}

/** A config file's version: the start of the SHA-256 of its text, or "none" when there is no file. */
export function versionOf(text: string | null): string {
  return text === null ? NO_FILE_VERSION : createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export const NO_FILE_VERSION = "none";

export interface VersionedConfig {
  data: DashboardData;
  /** Changes whenever the file's text changes; see versionOf(). */
  version: string;
}

/** Thrown when a save was based on an older version of the file. */
export class ConflictError extends Error {
  constructor(readonly current: VersionedConfig) {
    super("The dashboard was changed somewhere else.");
  }
}

/** Reads the config and its version, creating it from the starter content on first run. */
export async function readVersionedConfig(): Promise<VersionedConfig> {
  const file = configPath();
  const text = await readText(file);
  if (text === null) {
    try {
      return await writeQueued(defaultDashboard(), NO_FILE_VERSION);
    } catch (error) {
      // Another request created the file first; use that one.
      if (error instanceof ConflictError) return error.current;
      throw error;
    }
  }
  return { data: parseText(text, file).data, version: versionOf(text) };
}

/** Reads the config, creating it from the starter content on first run. */
export async function readConfig(): Promise<DashboardData> {
  return (await readVersionedConfig()).data;
}

let queue: Promise<unknown> = Promise.resolve();

/** Writes new contents, keeping a backup of the old ones (when there were any). */
async function replaceFile(file: string, oldText: string | null, newText: string) {
  const keep = backupLimit();
  if (oldText !== null && keep > 0) await backUp(file);
  await writeAtomically(file, newText);
  if (keep > 0) await pruneBackups(file, keep).catch((error) => console.error("Astrolinks: couldn't remove old backups:", error));
}

/**
 * Replaces the config with one of its backups, after backing up the current
 * file. The backup must be valid, and `name` must be one that listBackups()
 * returns, so a crafted name can't reach files outside backups/.
 */
export function restoreBackup(name: string): Promise<VersionedConfig> {
  const run = queue.then(async () => {
    const file = configPath();
    const backup = (await listBackups(file)).find((b) => b.name === name);
    if (!backup) throw new ConfigError(`There is no backup called ${name}.`);
    const text = await readFile(path.join(backupDir(file), backup.name), "utf8");
    const { data } = parseText(text, backup.name);
    const current = await readText(file);
    if (current !== text) await replaceFile(file, current, text);
    return { data, version: versionOf(text) };
  });
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Writes `data`, patching the existing YAML. With `expectedVersion`, refuses
 * (ConflictError) when the file changed since that version was read. The
 * check happens inside the queue, so concurrent saves can't slip past it.
 */
function writeQueued(data: DashboardData, expectedVersion?: string): Promise<VersionedConfig> {
  const run = queue.then(async () => {
    const file = configPath();
    const text = await readText(file);
    const currentVersion = versionOf(text);
    // parseText throws on a file that was broken by hand, so a save never
    // overwrites (and loses) the user's edits; they fix the file first.
    let doc: Document;
    if (text === null) {
      doc = newDocument(data);
    } else {
      const current = parseText(text, file);
      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        throw new ConflictError({ data: current.data, version: currentVersion });
      }
      doc = current.doc;
      stampIds(doc, current.data);
      doc.contents = patch(doc, doc.contents, data) as Document["contents"];
    }
    // A file deleted after the editor loaded is simply written again from what's sent.
    const output = doc.toString({ lineWidth: 0 });
    if (output !== text) await replaceFile(file, text, output);
    return { data, version: versionOf(output) };
  });
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Validates and saves the whole dashboard. Pass the version the change was
 * based on to reject stale saves (see ConflictError). Returns the data as
 * stored and the new version.
 */
export async function writeConfig(input: unknown, expectedVersion?: string): Promise<VersionedConfig> {
  const result = parseDashboard(input);
  if (!result.ok) throw new ConfigError(result.error);
  return writeQueued(result.data, expectedVersion);
}
