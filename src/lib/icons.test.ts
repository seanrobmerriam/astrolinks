import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findIconLinks, getIcon, resetIconState, sniffImageType } from "./icons";
import { iconProblem, parseDashboard } from "./schema";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const ICO = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script>alert(1)</script></svg>';

let server: http.Server;
let base: string;
let hits: Record<string, number>;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const url = request.url ?? "/";
    hits[url] = (hits[url] ?? 0) + 1;
    const routes: Record<string, () => void> = {
      "/app/": () => response.writeHead(200, { "content-type": "text/html" }).end('<html><head><link rel="icon" href="/static/logo.png"></head><body>hi</body></html>'),
      "/static/logo.png": () => response.writeHead(200, { "content-type": "application/octet-stream" }).end(PNG),
      "/bare/": () => response.writeHead(200, { "content-type": "text/html" }).end("<html><head></head></html>"),
      "/favicon.ico": () => response.writeHead(200).end(ICO),
      "/img.png": () => response.writeHead(200, { "content-type": "image/png" }).end(PNG),
      "/moved.png": () => response.writeHead(302, { location: "/img.png" }).end(),
      "/page.png": () => response.writeHead(200, { "content-type": "image/png" }).end("<html>not an image</html>"),
      "/huge.png": () => response.writeHead(200).end(Buffer.concat([PNG, Buffer.alloc(600 * 1024)])),
      "/cdn/svg/jellyfin.svg": () => response.writeHead(200, { "content-type": "image/svg+xml" }).end(SVG),
      "/cdn/png/onlypng.png": () => response.writeHead(200).end(PNG),
    };
    (routes[url] ?? (() => response.writeHead(404).end()))();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

let dir: string;

beforeEach(async () => {
  hits = {};
  resetIconState();
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-icons-"));
  process.env.ASTROLINKS_CONFIG = path.join(dir, "astrolinks.yaml");
  process.env.ASTROLINKS_ICON_CDN = `${base}/cdn`;
});

afterEach(async () => {
  delete process.env.ASTROLINKS_CONFIG;
  delete process.env.ASTROLINKS_ICON_CDN;
  await rm(dir, { recursive: true, force: true });
});

describe("icon values", () => {
  it.each(["favicon", "di:jellyfin", "di:home-assistant", "local:router.png", "https://example.com/a.png"])("accepts %s", (value) => {
    expect(iconProblem(value)).toBeNull();
  });
  it.each(["di:Bad Name", "local:../secret", "local:a/b.png", "javascript:alert(1)", "data:image/png;base64,AA", "jellyfin"])(
    "rejects %s",
    (value) => {
      expect(iconProblem(value)).not.toBeNull();
    },
  );
  it("is optional in the schema and validated when set", () => {
    const ok = parseDashboard({ services: [{ name: "A", url: "http://a.lan", icon: "di:a" }] });
    expect(ok.ok && ok.data.services[0].icon).toBe("di:a");
    const bad = parseDashboard({ services: [{ name: "A", url: "http://a.lan", icon: "local:../x" }] });
    expect(bad.ok ? "" : bad.error).toMatch(/^services\[0\]\.icon: local: icons are file names/);
  });
});

describe("sniffImageType", () => {
  it("recognises allowed images by their first bytes", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(ICO)).toBe("image/x-icon");
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageType(Buffer.from(SVG))).toBe("image/svg+xml");
    expect(sniffImageType(Buffer.from('<?xml version="1.0"?>\n<!-- x -->\n<svg width="1"></svg>'))).toBe("image/svg+xml");
  });
  it("refuses everything else", () => {
    expect(sniffImageType(Buffer.from("<html><svg></svg></html>"))).toBeNull();
    expect(sniffImageType(Buffer.from("alert(1)"))).toBeNull();
    expect(sniffImageType(Buffer.alloc(0))).toBeNull();
  });
});

describe("findIconLinks", () => {
  it("finds icon links in the head, best first, resolved against the page", () => {
    const html = `<head>
      <link rel="stylesheet" href="/a.css">
      <link rel="shortcut icon" href="favicon.png">
      <link href='/apple.png' rel='apple-touch-icon'>
      <link rel=icon href=/logo.svg>
    </head><body><link rel="icon" href="/ignored.png"></body>`;
    expect(findIconLinks(html, "http://svc.lan/app/")).toEqual([
      "http://svc.lan/apple.png",
      "http://svc.lan/logo.svg",
      "http://svc.lan/app/favicon.png",
    ]);
  });
});

describe("getIcon", () => {
  it("fetches an image URL, following redirects", async () => {
    expect(await getIcon(`${base}/moved.png`, "http://x")).toEqual({ type: "image/png", body: PNG });
  });

  it("serves from the disk cache after the first fetch", async () => {
    await getIcon(`${base}/img.png`, "http://x");
    resetIconState();
    await getIcon(`${base}/img.png`, "http://x");
    expect(hits["/img.png"]).toBe(1);
    expect((await readdir(path.join(dir, "cache", "icons"))).sort()).toHaveLength(2);
  });

  it("refetches once the cache is a week old", async () => {
    await getIcon(`${base}/img.png`, "http://x");
    await getIcon(`${base}/img.png`, "http://x", Date.now() + 8 * 86_400_000);
    expect(hits["/img.png"]).toBe(2);
  });

  it("finds the favicon from the page's link tags", async () => {
    expect((await getIcon("favicon", `${base}/app/`)).type).toBe("image/png");
    expect(hits["/static/logo.png"]).toBe(1);
  });

  it("falls back to /favicon.ico", async () => {
    expect((await getIcon("favicon", `${base}/bare/`)).type).toBe("image/x-icon");
  });

  it("gets Dashboard Icons as SVG, or PNG when there is no SVG", async () => {
    expect((await getIcon("di:jellyfin", "http://x")).type).toBe("image/svg+xml");
    expect((await getIcon("di:onlypng", "http://x")).type).toBe("image/png");
  });

  it("refuses files that aren't images, and oversized ones", async () => {
    await expect(getIcon(`${base}/page.png`, "http://x")).rejects.toThrow(/is not an SVG, PNG, WebP, ICO or JPEG image/);
    await expect(getIcon(`${base}/huge.png`, "http://x")).rejects.toThrow(/larger than 512 KB/);
    await expect(getIcon(`${base}/missing.png`, "http://x")).rejects.toThrow(/HTTP 404/);
  });

  it("remembers a failure for a while instead of asking again", async () => {
    await expect(getIcon(`${base}/missing.png`, "http://x")).rejects.toThrow();
    await expect(getIcon(`${base}/missing.png`, "http://x")).rejects.toThrow();
    expect(hits["/missing.png"]).toBe(1);
  });

  it("reads local icons from the icons folder only", async () => {
    await mkdir(path.join(dir, "icons"));
    await writeFile(path.join(dir, "icons", "router.png"), PNG);
    await writeFile(path.join(dir, "secret.png"), PNG);
    expect((await getIcon("local:router.png", "http://x")).type).toBe("image/png");
    await expect(getIcon("local:missing.png", "http://x")).rejects.toThrow(/no file missing.png/);
    await expect(getIcon("local:../secret.png", "http://x")).rejects.toThrow(/file names/);
  });
});
