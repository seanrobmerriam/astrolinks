// The leading underscore keeps Astro from treating this file as a route.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { APIContext } from "astro";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "./icon";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-icon-api-"));
  process.env.ASTROLINKS_CONFIG = path.join(dir, "astrolinks.yaml");
  await mkdir(path.join(dir, "icons"));
  await writeFile(path.join(dir, "icons", "evil.svg"), SVG);
  await writeFile(
    process.env.ASTROLINKS_CONFIG,
    "services:\n  - id: a\n    name: A\n    url: http://a.lan\n    icon: local:evil.svg\n  - id: b\n    name: B\n    url: http://b.lan\n",
  );
});

afterEach(async () => {
  delete process.env.ASTROLINKS_CONFIG;
  await rm(dir, { recursive: true, force: true });
});

const call = (query: string, user: string | null = null) => {
  const url = new URL(`http://localhost/api/icon?${query}`);
  return GET({ request: new Request(url), url, locals: { user } } as unknown as APIContext);
};

describe("GET /api/icon", () => {
  it("serves an SVG with headers that stop scripts from running", async () => {
    const response = await call("service=a");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("answers 404 for unknown services and services without an icon", async () => {
    expect((await call("service=zzz")).status).toBe(404);
    expect((await call("service=b")).status).toBe(404);
  });

  it("previews only for signed-in users", async () => {
    expect((await call("preview=local%3Aevil.svg")).status).toBe(404);
    expect((await call("preview=local%3Aevil.svg", "admin")).status).toBe(200);
  });
});
