// Server-only: who may edit the dashboard.
//
// Modes, picked by environment variables (read on each call, so tests can change them):
//
// - Password: ASTROLINKS_PASSWORD_HASH (from `bun run hash-password`) or
//   ASTROLINKS_PASSWORD. Signing in sets a signed session cookie.
// - Trusted proxy: ASTROLINKS_AUTH_HEADER (e.g. Remote-User) plus
//   ASTROLINKS_TRUSTED_PROXIES. The header is believed only on requests that
//   come straight from a listed proxy address. Can be combined with a password.
// - None: ASTROLINKS_AUTH=none. Anyone can edit, as before login existed.
// - Nothing set: the dashboard is read-only.
//
// ASTROLINKS_PRIVATE=true also requires signing in to view the dashboard.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { configPath } from "./config";
import { isPasswordHash, verifyPassword } from "./password";

export const SESSION_COOKIE = "astrolinks_session";
const SESSION_DAYS = 30;
const LOGIN_WINDOW_MS = 60_000;
const MAX_FAILED_LOGINS = 5;

export interface AuthSettings {
  /** Anyone may edit (ASTROLINKS_AUTH=none). */
  open: boolean;
  /** Stored hash, or a plain password marked with "plain:". */
  password: string | null;
  proxyHeader: string | null;
  trustedProxies: string[];
  private: boolean;
}

export function authSettings(): AuthSettings {
  const env = process.env;
  const hash = env.ASTROLINKS_PASSWORD_HASH?.trim();
  const plain = env.ASTROLINKS_PASSWORD;
  const proxyHeader = env.ASTROLINKS_AUTH_HEADER?.trim().toLowerCase() || null;
  return {
    open: env.ASTROLINKS_AUTH?.trim().toLowerCase() === "none",
    password: hash ? hash : plain ? `plain:${plain}` : null,
    proxyHeader,
    trustedProxies: (env.ASTROLINKS_TRUSTED_PROXIES ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    private: /^(1|true|yes)$/i.test(env.ASTROLINKS_PRIVATE?.trim() ?? ""),
  };
}

/** What the page needs to know to show the right buttons. */
export interface AuthInfo {
  /** How editing is unlocked: "open" (no login), "password", "proxy" (header only) or "off". */
  mode: "open" | "password" | "proxy" | "off";
  /** The signed-in user, "anonymous" in open mode, or null. */
  user: string | null;
  /** True when the user signed in with the password (and can sign out here). */
  session: boolean;
}

export function authMode(settings = authSettings()): AuthInfo["mode"] {
  if (settings.open) return "open";
  if (settings.password) return "password";
  if (settings.proxyHeader && settings.trustedProxies.length > 0) return "proxy";
  return "off";
}

let warned = false;

/** Logs the auth setup once, with a warning for setups that need attention. */
export function logAuthModeOnce() {
  if (warned) return;
  warned = true;
  const settings = authSettings();
  const mode = authMode(settings);
  if (mode === "open") {
    console.warn("Astrolinks: ASTROLINKS_AUTH=none, so anyone who can reach this server can edit the dashboard.");
  } else if (mode === "off") {
    console.warn(
      "Astrolinks: no login is configured, so the dashboard is read-only. Set ASTROLINKS_PASSWORD_HASH (see `bun run hash-password`) to enable editing.",
    );
    if (settings.private) console.warn("Astrolinks: ASTROLINKS_PRIVATE is set but nobody can sign in, so nobody can view the dashboard.");
  } else if (settings.password && !settings.password.startsWith("plain:") && !isPasswordHash(settings.password)) {
    console.warn("Astrolinks: ASTROLINKS_PASSWORD_HASH isn't a hash from `bun run hash-password`, so signing in will fail.");
  }
  if (settings.proxyHeader && settings.trustedProxies.length === 0) {
    console.warn("Astrolinks: ASTROLINKS_AUTH_HEADER is set without ASTROLINKS_TRUSTED_PROXIES, so the header is ignored.");
  }
}

// ---------------------------------------------------------------- passwords

const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();

function equal(a: Buffer, b: Buffer) {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkPassword(password: string, settings = authSettings()): boolean {
  const stored = settings.password;
  if (!stored) return false;
  if (stored.startsWith("plain:")) {
    // Compare HMACs so the comparison takes the same time whatever the lengths.
    const key = randomBytes(32);
    return equal(hmac(key, password), hmac(key, stored.slice("plain:".length)));
  }
  return verifyPassword(password, stored);
}

// ---------------------------------------------------------------- sessions

let secretCache: { file: string; secret: string } | null = null;

/** Signing key: ASTROLINKS_SESSION_SECRET, or one generated once and kept next to the config file. */
export async function sessionSecret(): Promise<string> {
  const fromEnv = process.env.ASTROLINKS_SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const file = path.join(path.dirname(configPath()), ".session-secret");
  if (secretCache?.file === file) return secretCache.secret;
  let secret: string;
  try {
    secret = (await readFile(file, "utf8")).trim();
  } catch {
    secret = "";
  }
  if (secret.length < 32) {
    secret = randomBytes(32).toString("base64url");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${secret}\n`, { mode: 0o600 });
    await chmod(file, 0o600).catch(() => undefined);
  }
  secretCache = { file, secret };
  return secret;
}

/** Changes when the password changes, so old sessions stop working. */
const passwordTag = (secret: string, settings: AuthSettings) =>
  hmac(secret, `password:${settings.password ?? ""}`).toString("base64url").slice(0, 16);

interface SessionPayload {
  sub: string;
  exp: number;
  pw: string;
}

export async function createSession(user: string, settings = authSettings(), now = Date.now()) {
  const secret = await sessionSecret();
  const payload: SessionPayload = { sub: user, exp: now + SESSION_DAYS * 86_400_000, pw: passwordTag(secret, settings) };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${hmac(secret, body).toString("base64url")}`;
}

export async function readSession(token: string | undefined, settings = authSettings(), now = Date.now()): Promise<string | null> {
  if (!token || !settings.password) return null;
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const secret = await sessionSecret();
  if (!equal(Buffer.from(signature, "base64url"), hmac(secret, body))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
    if (typeof payload.sub !== "string" || typeof payload.exp !== "number" || payload.exp < now) return null;
    if (payload.pw !== passwordTag(secret, settings)) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

export function sessionCookie(token: string, secure: boolean) {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_DAYS * 86_400}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function clearSessionCookie(secure: boolean) {
  return [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0", ...(secure ? ["Secure"] : [])].join("; ");
}

export function readCookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

// ---------------------------------------------------------------- addresses

/** Strips the IPv4-mapped IPv6 prefix (::ffff:192.168.1.2). */
export function normalizeAddress(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "").toLowerCase();
}

function ipv4ToNumber(address: string) {
  return address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

/** True when `address` matches one of the entries: exact addresses, or IPv4 ranges like 172.16.0.0/12. */
export function addressMatches(address: string, entries: string[]): boolean {
  const ip = normalizeAddress(address);
  return entries.some((raw) => {
    const entry = raw.trim().toLowerCase();
    const [base, bits] = entry.split("/");
    if (bits === undefined) return normalizeAddress(base) === ip;
    if (isIP(base) !== 4 || isIP(ip) !== 4) return false;
    const prefix = Number(bits);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return ((ipv4ToNumber(ip) & mask) >>> 0) === ((ipv4ToNumber(base) & mask) >>> 0);
  });
}

const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10"];

export function isPrivateAddress(address: string): boolean {
  const ip = normalizeAddress(address);
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  return isIP(ip) === 4 && addressMatches(ip, PRIVATE_RANGES);
}

// ---------------------------------------------------------------- requests

/** The user for a request: from a trusted proxy's header, the session cookie, or open mode. */
export async function resolveUser(request: Request, clientAddress: string | undefined, settings = authSettings()): Promise<AuthInfo> {
  const mode = authMode(settings);
  if (mode === "open") return { mode, user: "anonymous", session: false };

  if (settings.proxyHeader && clientAddress && addressMatches(clientAddress, settings.trustedProxies)) {
    const user = request.headers.get(settings.proxyHeader)?.trim();
    if (user) return { mode, user: user.slice(0, 200), session: false };
  }
  const user = await readSession(readCookie(request.headers.get("cookie"), SESSION_COOKIE), settings);
  return { mode, user, session: user !== null };
}

/** True when the request reached Astrolinks over HTTPS (directly or through a proxy that says so). */
export function isSecure(url: URL, request: Request): boolean {
  return url.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
}

// ---------------------------------------------------------------- login rate limit

const failures = new Map<string, number[]>();

/** Seconds to wait before another attempt is allowed, or 0. */
export function loginRetryAfter(client: string, now = Date.now()): number {
  const recent = (failures.get(client) ?? []).filter((at) => now - at < LOGIN_WINDOW_MS);
  if (recent.length === 0) failures.delete(client);
  else failures.set(client, recent);
  if (recent.length < MAX_FAILED_LOGINS) return 0;
  return Math.max(1, Math.ceil((recent[0] + LOGIN_WINDOW_MS - now) / 1000));
}

export function recordFailedLogin(client: string, now = Date.now()) {
  const list = failures.get(client) ?? [];
  list.push(now);
  failures.set(client, list);
  // Keep the map from growing without bound under a flood of addresses.
  if (failures.size > 10_000) failures.delete(failures.keys().next().value!);
}

export function clearFailedLogins(client: string) {
  failures.delete(client);
}

/** For tests. */
export function resetAuthState() {
  failures.clear();
  secretCache = null;
  warned = false;
}
