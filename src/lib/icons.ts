// Server-only: finds, fetches and caches service icons.
//
// A service's `icon` can be:
// - di:<name>     an icon from Dashboard Icons (github.com/homarr-labs/dashboard-icons)
// - favicon       the service's own favicon
// - an http(s) URL to an image
// - local:<file>  a file in the icons/ folder next to the config (/data/icons in Docker)
//
// Remote icons are fetched by the server and cached on disk under cache/icons/
// next to the config for a week, so browsers never call third-party sites and
// self-signed certificates work. Only a few image types are accepted, decided
// from the file's first bytes rather than what the server claims, and capped
// in size. Icons are shown with <img>, so scripts in an SVG never run.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { configPath } from "./config";
import { iconProblem } from "./schema";

const MAX_ICON_BYTES = 512 * 1024;
const MAX_PAGE_BYTES = 256 * 1024;
const TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const CACHE_TTL_MS = 7 * 86_400_000;
/** Failed lookups are remembered briefly so a broken icon doesn't cost a request on every page view. */
const FAILURE_TTL_MS = 10 * 60_000;

export type IconType = "image/svg+xml" | "image/png" | "image/webp" | "image/x-icon" | "image/jpeg";

export interface Icon {
  type: IconType;
  body: Buffer;
}

export class IconError extends Error {}

/** Base URL for di: icons; ASTROLINKS_ICON_CDN can point at a mirror. */
function dashboardIconsBase(): string {
  return (process.env.ASTROLINKS_ICON_CDN || "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons").replace(/\/+$/, "");
}

/** Decides the image type from the first bytes. Returns null for anything else (HTML, scripts, …). */
export function sniffImageType(body: Buffer): IconType | null {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return "image/jpeg";
  if (body.length >= 12 && body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (body.length >= 4 && body[0] === 0 && body[1] === 0 && (body[2] === 1 || body[2] === 2) && body[3] === 0) return "image/x-icon";
  const start = body.toString("utf8", 0, Math.min(body.length, 1024)).replace(/^\uFEFF/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(start)) return "image/svg+xml";
  return null;
}

interface Fetched {
  body: Buffer;
  url: string;
  contentType: string;
}

/** GET with a size cap, a timeout and a few redirects. Certificate errors are ignored (self-signed homelab services). */
function fetchLimited(url: string, maxBytes: number, accept: string, redirects = 0): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return reject(new IconError("invalid URL"));
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") return reject(new IconError("only http(s) URLs are fetched"));
    const client = target.protocol === "https:" ? https : http;
    const request = client.request(
      target,
      { method: "GET", headers: { "user-agent": "Astrolinks icon fetcher", accept }, rejectUnauthorized: false },
      (response) => {
        const code = response.statusCode ?? 0;
        if (code >= 300 && code < 400 && response.headers.location) {
          response.resume();
          if (redirects >= MAX_REDIRECTS) return reject(new IconError("too many redirects"));
          return resolve(fetchLimited(new URL(response.headers.location, target).href, maxBytes, accept, redirects + 1));
        }
        if (code < 200 || code >= 300) {
          response.resume();
          return reject(new IconError(`HTTP ${code} from ${target.host}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy();
            reject(new IconError(`larger than ${Math.round(maxBytes / 1024)} KB`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve({ body: Buffer.concat(chunks), url: target.href, contentType: String(response.headers["content-type"] ?? "") }));
        response.on("error", (error) => reject(new IconError(error.message)));
      },
    );
    request.setTimeout(TIMEOUT_MS, () => request.destroy(new IconError(`no answer within ${TIMEOUT_MS / 1000}s`)));
    request.on("error", (error) => reject(error instanceof IconError ? error : new IconError(error.message)));
    request.end();
  });
}

async function fetchImage(url: string): Promise<Icon> {
  const { body } = await fetchLimited(url, MAX_ICON_BYTES, "image/*");
  const type = sniffImageType(body);
  if (!type) throw new IconError(`${url} is not an SVG, PNG, WebP, ICO or JPEG image`);
  return { type, body };
}

/** Icon links in a page's <head>, best first (apple-touch-icon is usually the largest). */
export function findIconLinks(html: string, pageUrl: string): string[] {
  const end = html.search(/<\/head>/i);
  const head = end >= 0 ? html.slice(0, end) : html;
  const found: { href: string; rank: number }[] = [];
  for (const tag of head.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1].toLowerCase() ?? "";
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const value = href?.[1] ?? href?.[2] ?? href?.[3];
    if (!value) continue;
    const words = rel.split(/\s+/);
    const rank = words.includes("apple-touch-icon") ? 0 : words.includes("icon") ? (/\.svg(\?|$)/i.test(value) ? 1 : 2) : -1;
    if (rank < 0) continue;
    try {
      found.push({ href: new URL(value.replace(/&amp;/g, "&"), pageUrl).href, rank });
    } catch {}
  }
  return found.sort((a, b) => a.rank - b.rank).map((link) => link.href);
}

async function fetchFavicon(serviceUrl: string): Promise<Icon> {
  let candidates: string[] = [];
  let base = serviceUrl;
  try {
    const page = await fetchLimited(serviceUrl, MAX_PAGE_BYTES, "text/html");
    base = page.url;
    candidates = findIconLinks(page.body.toString("utf8"), page.url);
  } catch {
    // No page (or not HTML): try /favicon.ico below.
  }
  candidates.push(new URL("/favicon.ico", base).href);
  let lastError: unknown;
  for (const url of [...new Set(candidates)]) {
    try {
      return await fetchImage(url);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new IconError("no favicon found");
}

async function fetchDashboardIcon(name: string): Promise<Icon> {
  const base = dashboardIconsBase();
  try {
    return await fetchImage(`${base}/svg/${name}.svg`);
  } catch {
    return fetchImage(`${base}/png/${name}.png`);
  }
}

export function iconsDir(): string {
  return path.join(path.dirname(configPath()), "icons");
}

async function readLocalIcon(file: string): Promise<Icon> {
  // iconProblem() already refused folders and "..", but check the resolved path too.
  const dir = iconsDir();
  const full = path.resolve(dir, file);
  if (path.dirname(full) !== dir) throw new IconError("local icons must be in the icons folder");
  const info = await stat(full).catch(() => null);
  if (!info?.isFile()) throw new IconError(`no file ${file} in ${dir}`);
  if (info.size > MAX_ICON_BYTES) throw new IconError(`${file} is larger than ${MAX_ICON_BYTES / 1024} KB`);
  const body = await readFile(full);
  const type = sniffImageType(body);
  if (!type) throw new IconError(`${file} is not an SVG, PNG, WebP, ICO or JPEG image`);
  return { type, body };
}

/** A short key for an icon value and the service URL it belongs to; it changes when either changes. */
export function iconKey(icon: string, serviceUrl: string): string {
  return createHash("sha256").update(`${icon}\n${icon === "favicon" ? serviceUrl : ""}`).digest("hex").slice(0, 16);
}

const failures = new Map<string, { at: number; message: string }>();
const inFlight = new Map<string, Promise<Icon>>();

async function fetchRemote(icon: string, serviceUrl: string): Promise<Icon> {
  if (icon === "favicon") return fetchFavicon(serviceUrl);
  if (icon.startsWith("di:")) return fetchDashboardIcon(icon.slice(3));
  return fetchImage(icon);
}

/**
 * The icon for a service, from the disk cache when it's fresh. Local icons are
 * read from the icons folder each time (they're already on disk).
 */
export async function getIcon(icon: string, serviceUrl: string, now = Date.now()): Promise<Icon> {
  const problem = iconProblem(icon);
  if (problem) throw new IconError(problem);
  if (icon.startsWith("local:")) return readLocalIcon(icon.slice("local:".length));

  const key = iconKey(icon, serviceUrl);
  const dir = path.join(path.dirname(configPath()), "cache", "icons");
  const bodyFile = path.join(dir, `${key}.bin`);
  const metaFile = path.join(dir, `${key}.json`);

  const cached = await readCached(bodyFile, metaFile);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached.icon;

  const failure = failures.get(key);
  if (failure && now - failure.at < FAILURE_TTL_MS) {
    if (cached) return cached.icon;
    throw new IconError(failure.message);
  }

  let pending = inFlight.get(key);
  if (!pending) {
    pending = fetchRemote(icon, serviceUrl).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  try {
    const fresh = await pending;
    failures.delete(key);
    await writeCached(dir, bodyFile, metaFile, fresh, now).catch((error) => console.error("Astrolinks: couldn't cache an icon:", error));
    return fresh;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.set(key, { at: now, message });
    // A stale copy is better than no icon when the source is down.
    if (cached) return cached.icon;
    throw new IconError(message);
  }
}

async function readCached(bodyFile: string, metaFile: string): Promise<{ icon: Icon; fetchedAt: number } | null> {
  try {
    const meta = JSON.parse(await readFile(metaFile, "utf8")) as { type: IconType; fetchedAt: number };
    const body = await readFile(bodyFile);
    // Re-check: the cache folder could have been tampered with.
    if (sniffImageType(body) !== meta.type) return null;
    return { icon: { type: meta.type, body }, fetchedAt: meta.fetchedAt };
  } catch {
    return null;
  }
}

async function writeCached(dir: string, bodyFile: string, metaFile: string, icon: Icon, now: number) {
  await mkdir(dir, { recursive: true });
  const temp = `${bodyFile}.${process.pid}.tmp`;
  await writeFile(temp, icon.body);
  await rename(temp, bodyFile);
  await writeFile(metaFile, JSON.stringify({ type: icon.type, fetchedAt: now }));
}

/** For tests. */
export function resetIconState() {
  failures.clear();
  inFlight.clear();
}
