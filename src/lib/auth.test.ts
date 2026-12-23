import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addressMatches,
  authMode,
  authSettings,
  checkPassword,
  createSession,
  isPrivateAddress,
  loginRetryAfter,
  readCookie,
  readSession,
  recordFailedLogin,
  resetAuthState,
  resolveUser,
  sessionCookie,
} from "./auth";
import { hashPassword, verifyPassword } from "./password";

const ENV_KEYS = [
  "ASTROLINKS_AUTH",
  "ASTROLINKS_PASSWORD",
  "ASTROLINKS_PASSWORD_HASH",
  "ASTROLINKS_AUTH_HEADER",
  "ASTROLINKS_TRUSTED_PROXIES",
  "ASTROLINKS_PRIVATE",
  "ASTROLINKS_SESSION_SECRET",
  "ASTROLINKS_CONFIG",
];

let dir: string;

beforeEach(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  dir = await mkdtemp(path.join(os.tmpdir(), "astrolinks-auth-"));
  process.env.ASTROLINKS_CONFIG = path.join(dir, "astrolinks.yaml");
  resetAuthState();
});

afterEach(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  await rm(dir, { recursive: true, force: true });
});

const request = (headers: Record<string, string> = {}) => new Request("http://dash.lan/", { headers });

describe("passwords", () => {
  it("hashes and verifies", () => {
    const hash = hashPassword("correct horse");
    expect(hash).toMatch(/^scrypt:16384:8:1:[\w-]+:[\w-]+$/);
    expect(hash).not.toContain("$");
    expect(verifyPassword("correct horse", hash)).toBe(true);
    expect(verifyPassword("wrong horse", hash)).toBe(false);
    expect(verifyPassword("correct horse", "not-a-hash")).toBe(false);
    expect(hashPassword("x")).not.toBe(hashPassword("x")); // salted
  });

  it("checks against a hash or a plain password", () => {
    process.env.ASTROLINKS_PASSWORD_HASH = hashPassword("s3cret!!");
    expect(checkPassword("s3cret!!")).toBe(true);
    expect(checkPassword("nope")).toBe(false);
    delete process.env.ASTROLINKS_PASSWORD_HASH;
    process.env.ASTROLINKS_PASSWORD = "plain-pass";
    expect(checkPassword("plain-pass")).toBe(true);
    expect(checkPassword("plain-pas")).toBe(false);
  });
});

describe("authMode", () => {
  it("is off when nothing is set", () => {
    expect(authMode()).toBe("off");
  });
  it("picks each mode from the environment", () => {
    process.env.ASTROLINKS_AUTH = "none";
    expect(authMode()).toBe("open");
    delete process.env.ASTROLINKS_AUTH;
    process.env.ASTROLINKS_AUTH_HEADER = "Remote-User";
    expect(authMode()).toBe("off"); // a header without trusted proxies is ignored
    process.env.ASTROLINKS_TRUSTED_PROXIES = "10.0.0.2";
    expect(authMode()).toBe("proxy");
    process.env.ASTROLINKS_PASSWORD = "pw";
    expect(authMode()).toBe("password");
  });
  it("reads ASTROLINKS_PRIVATE", () => {
    expect(authSettings().private).toBe(false);
    process.env.ASTROLINKS_PRIVATE = "true";
    expect(authSettings().private).toBe(true);
  });
});

describe("sessions", () => {
  beforeEach(() => {
    process.env.ASTROLINKS_PASSWORD = "pw-one";
  });

  it("round-trips a signed session", async () => {
    const token = await createSession("admin");
    expect(await readSession(token)).toBe("admin");
  });

  it("rejects tampered, expired and foreign tokens", async () => {
    const token = await createSession("admin");
    const [body, signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), sub: "root" })).toString("base64url");
    expect(await readSession(`${forged}.${signature}`)).toBeNull();
    expect(await readSession(token, authSettings(), Date.now() + 31 * 86_400_000)).toBeNull();
    expect(await readSession("garbage")).toBeNull();
    expect(await readSession(undefined)).toBeNull();
  });

  it("stops working when the password changes", async () => {
    const token = await createSession("admin");
    process.env.ASTROLINKS_PASSWORD = "pw-two";
    expect(await readSession(token)).toBeNull();
  });

  it("stops working when the secret changes", async () => {
    process.env.ASTROLINKS_SESSION_SECRET = "a".repeat(40);
    const token = await createSession("admin");
    process.env.ASTROLINKS_SESSION_SECRET = "b".repeat(40);
    expect(await readSession(token)).toBeNull();
  });

  it("keeps a generated secret next to the config, readable only by its owner", async () => {
    await createSession("admin");
    const file = path.join(dir, ".session-secret");
    expect((await readFile(file, "utf8")).trim().length).toBeGreaterThanOrEqual(32);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // A restart (empty cache) reads the same secret, so sessions survive.
    const token = await createSession("admin");
    resetAuthState();
    expect(await readSession(token)).toBe("admin");
  });

  it("builds the cookie with the right flags", () => {
    expect(sessionCookie("t", false)).toBe("astrolinks_session=t; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000");
    expect(sessionCookie("t", true)).toMatch(/; Secure$/);
    expect(readCookie("a=1; astrolinks_session=abc.def; b=2", "astrolinks_session")).toBe("abc.def");
  });
});

describe("resolveUser", () => {
  it("lets everyone edit in open mode", async () => {
    process.env.ASTROLINKS_AUTH = "none";
    expect(await resolveUser(request(), "203.0.113.9")).toEqual({ mode: "open", user: "anonymous", session: false });
  });

  it("accepts the proxy header only from a listed proxy", async () => {
    process.env.ASTROLINKS_AUTH_HEADER = "Remote-User";
    process.env.ASTROLINKS_TRUSTED_PROXIES = "10.0.0.2, 172.16.0.0/12";
    const withHeader = request({ "remote-user": "sean" });
    expect((await resolveUser(withHeader, "10.0.0.2")).user).toBe("sean");
    expect((await resolveUser(withHeader, "::ffff:172.18.0.5")).user).toBe("sean");
    expect((await resolveUser(withHeader, "192.168.1.50")).user).toBeNull();
    expect((await resolveUser(request(), "10.0.0.2")).user).toBeNull();
  });

  it("reads the session cookie", async () => {
    process.env.ASTROLINKS_PASSWORD = "pw";
    const token = await createSession("admin");
    expect(await resolveUser(request({ cookie: `astrolinks_session=${token}` }), "192.168.1.2")).toEqual({
      mode: "password",
      user: "admin",
      session: true,
    });
    expect((await resolveUser(request(), "192.168.1.2")).user).toBeNull();
  });
});

describe("addresses", () => {
  it("matches exact addresses and IPv4 ranges", () => {
    expect(addressMatches("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(addressMatches("11.1.2.3", ["10.0.0.0/8"])).toBe(false);
    expect(addressMatches("::1", ["::1"])).toBe(true);
    expect(addressMatches("10.0.0.1", ["10.0.0.0/33"])).toBe(false);
  });
  it("knows private addresses", () => {
    expect(isPrivateAddress("192.168.1.10")).toBe(true);
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("fd00::1")).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
  });
});

describe("login rate limit", () => {
  it("blocks after five failures a minute and lets up afterwards", () => {
    const now = 1_000_000;
    for (let i = 0; i < 4; i++) recordFailedLogin("1.2.3.4", now);
    expect(loginRetryAfter("1.2.3.4", now)).toBe(0);
    recordFailedLogin("1.2.3.4", now);
    expect(loginRetryAfter("1.2.3.4", now + 1_000)).toBe(59);
    expect(loginRetryAfter("5.6.7.8", now)).toBe(0);
    expect(loginRetryAfter("1.2.3.4", now + 60_001)).toBe(0);
  });
});
