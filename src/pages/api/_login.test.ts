// The leading underscore keeps Astro from treating this file as a route.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { APIContext } from "astro";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSession, resetAuthState } from "../../lib/auth";
import { POST as login } from "./login";
import { POST as logout } from "./logout";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-login-"));
  process.env.ASTROLINKS_CONFIG = path.join(dir, "astrolinks.yaml");
  process.env.ASTROLINKS_PASSWORD = "let-me-in";
  resetAuthState();
});

afterEach(async () => {
  delete process.env.ASTROLINKS_PASSWORD;
  delete process.env.ASTROLINKS_CONFIG;
  await rm(dir, { recursive: true, force: true });
});

function call(handler: typeof login, body: string, { url = "http://dash.lan/api/login", client = "192.168.1.9" } = {}) {
  const request = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  return handler({ request, url: new URL(url), clientAddress: client, locals: {} } as unknown as APIContext);
}

describe("POST /api/login", () => {
  it("sets a session cookie for the right password", async () => {
    const response = await call(login, JSON.stringify({ password: "let-me-in" }));
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^astrolinks_session=[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    expect(await readSession(cookie.split(";")[0].split("=")[1])).toBe("admin");
  });

  it("marks the cookie Secure over HTTPS", async () => {
    const response = await call(login, JSON.stringify({ password: "let-me-in" }), { url: "https://dash.example/api/login" });
    expect(response.headers.get("set-cookie")).toMatch(/; Secure$/);
  });

  it("refuses a wrong password, then rate-limits", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await call(login, JSON.stringify({ password: "guess" }))).status).toBe(401);
    }
    const limited = await call(login, JSON.stringify({ password: "let-me-in" }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Other clients aren't affected.
    expect((await call(login, JSON.stringify({ password: "let-me-in" }), { client: "192.168.1.10" })).status).toBe(200);
  });

  it("answers 404 when no password is set", async () => {
    delete process.env.ASTROLINKS_PASSWORD;
    expect((await call(login, JSON.stringify({ password: "x" }))).status).toBe(404);
  });

  it("rejects malformed bodies", async () => {
    expect((await call(login, "{nope")).status).toBe(400);
  });
});

describe("POST /api/logout", () => {
  it("clears the cookie", async () => {
    const response = await call(logout, "", { url: "http://dash.lan/api/logout" });
    expect(response.headers.get("set-cookie")).toMatch(/^astrolinks_session=; .*Max-Age=0/);
  });
});
