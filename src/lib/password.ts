// Password hashing with scrypt from node:crypto, so there is no extra dependency.
// Kept free of other imports so `node scripts/hash-password.ts` can use it
// directly (Node strips the types).
//
// Format: scrypt:<N>:<r>:<p>:<salt>:<hash>, salt and hash in base64url. It has
// no "$", so it can go into compose.yaml without escaping.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH, { N, r: R, p: P });
  return ["scrypt", N, R, P, salt.toString("base64url"), hash.toString("base64url")].join(":");
}

/** True when `stored` has the hash format above. */
export function isPasswordHash(stored: string): boolean {
  return /^scrypt:\d+:\d+:\d+:[\w-]+:[\w-]+$/.test(stored);
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!isPasswordHash(stored)) return false;
  const [, n, r, p, salt, hash] = stored.split(":");
  const expected = Buffer.from(hash, "base64url");
  let actual: Buffer;
  try {
    // maxmem leaves room for a hash made with a higher N than the default.
    actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: 256 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
