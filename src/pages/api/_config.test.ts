// The leading underscore keeps Astro from treating this file as a route.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { APIContext } from "astro";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET, PUT } from "./config";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-api-"));
  file = path.join(dir, "astrolinks.yaml");
  process.env.ASTROLINKS_CONFIG = file;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  delete process.env.ASTROLINKS_CONFIG;
});

/** Calls a route handler with just the parts of the context it uses. */
function call(handler: typeof GET, request: Request) {
  return handler({ request, url: new URL(request.url), locals: {} } as unknown as APIContext);
}

function put(body: string, headers: Record<string, string> = { "content-type": "application/json", "if-match": "*" }) {
  return call(PUT, new Request("http://localhost/api/config", { method: "PUT", headers, body }));
}

async function currentVersion() {
  const response = await call(GET, new Request("http://localhost/api/config"));
  return (await response.json()).version as string;
}

describe("GET /api/config", () => {
  it("returns the dashboard", async () => {
    const response = await call(GET, new Request("http://localhost/api/config"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.services.length).toBeGreaterThan(0);
    expect(response.headers.get("etag")).toBe(`"${body.version}"`);
  });

  it("answers 500 with the reason when the file is broken", async () => {
    await writeFile(file, "services: [oops\n");
    const response = await call(GET, new Request("http://localhost/api/config"));
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatch(/is not valid YAML/);
  });
});

describe("PUT /api/config", () => {
  const valid = { services: [{ name: "Gitea", url: "http://git.lan" }], bookmarkGroups: [] };

  it("rejects a body that isn't JSON with 415", async () => {
    const response = await put(JSON.stringify(valid), { "content-type": "text/plain", "if-match": "*" });
    expect(response.status).toBe(415);
  });

  it("rejects a body over 1 MB with 413", async () => {
    const response = await put(JSON.stringify({ services: [], padding: "x".repeat(1_000_001) }));
    expect(response.status).toBe(413);
  });

  it("rejects malformed JSON with 400", async () => {
    const response = await put("{nope");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Body is not valid JSON" });
  });

  it("rejects invalid data with 422 and leaves the file alone", async () => {
    await writeFile(file, "services: []\n");
    const response = await put(JSON.stringify({ services: [{ name: "X", url: "javascript:alert(1)" }] }));
    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("services[0].url: must be a full URL starting with http:// or https://");
    expect(await readFile(file, "utf8")).toBe("services: []\n");
  });

  it("saves valid data and returns it as stored", async () => {
    const response = await put(JSON.stringify(valid));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(response.headers.get("etag")).toBe(`"${body.version}"`);
    expect(body.data.services[0]).toMatchObject({ id: "gitea", name: "Gitea", url: "http://git.lan", description: "" });
    expect(await readFile(file, "utf8")).toContain("name: Gitea");
  });

  it("needs If-Match (428)", async () => {
    const response = await put(JSON.stringify(valid), { "content-type": "application/json" });
    expect(response.status).toBe(428);
  });

  it("saves with the current version and refuses a stale one (409)", async () => {
    const version = await currentVersion();
    const first = await put(JSON.stringify(valid), { "content-type": "application/json", "if-match": `"${version}"` });
    expect(first.status).toBe(200);

    const stale = await put(JSON.stringify({ services: [] }), { "content-type": "application/json", "if-match": `"${version}"` });
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.data.services.map((s: { name: string }) => s.name)).toEqual(["Gitea"]);
    expect(body.version).toBe((await first.json()).version);
    expect(stale.headers.get("etag")).toBe(`"${body.version}"`);
  });

  it("refuses a save from a tab opened before a hand edit", async () => {
    const version = await currentVersion();
    await writeFile(file, `${await readFile(file, "utf8")}# edited by hand\n`);
    const response = await put(JSON.stringify(valid), { "content-type": "application/json", "if-match": `"${version}"` });
    expect(response.status).toBe(409);
  });
});
