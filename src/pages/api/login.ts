import type { APIRoute } from "astro";
import {
  authSettings,
  checkPassword,
  clearFailedLogins,
  createSession,
  isPrivateAddress,
  isSecure,
  loginRetryAfter,
  recordFailedLogin,
  sessionCookie,
} from "../../lib/auth";
import { json } from "../../lib/http";

/** Signs in with the dashboard password. Body: JSON { password }. */
export const POST: APIRoute = async ({ request, url, clientAddress }) => {
  const settings = authSettings();
  if (!settings.password) {
    return json({ error: "Signing in with a password isn't set up on this server." }, 404);
  }
  const client = clientAddress ?? "unknown";
  const wait = loginRetryAfter(client);
  if (wait > 0) {
    return json({ error: `Too many wrong passwords. Try again in ${wait} s.` }, 429, { "retry-after": String(wait) });
  }

  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return json({ error: "Expected a JSON body" }, 415);
  }
  const body = (await request.text()).slice(0, 10_000);
  let password: unknown;
  try {
    password = JSON.parse(body)?.password;
  } catch {
    return json({ error: "Body is not valid JSON" }, 400);
  }
  if (typeof password !== "string" || !checkPassword(password, settings)) {
    recordFailedLogin(client);
    return json({ error: "That password isn't right." }, 401);
  }

  clearFailedLogins(client);
  const secure = isSecure(url, request);
  if (!secure && clientAddress && !isPrivateAddress(clientAddress)) {
    console.warn(
      `Astrolinks: someone at ${clientAddress} signed in over plain HTTP from outside your network. Put Astrolinks behind HTTPS so the password and session can't be read on the way.`,
    );
  }
  return json({ user: "admin" }, 200, { "set-cookie": sessionCookie(await createSession("admin", settings), secure) });
};
