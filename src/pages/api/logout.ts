import type { APIRoute } from "astro";
import { clearSessionCookie, isSecure } from "../../lib/auth";
import { json } from "../../lib/http";

/** Signs out by clearing the session cookie. */
export const POST: APIRoute = ({ request, url }) => json({ ok: true }, 200, { "set-cookie": clearSessionCookie(isSecure(url, request)) });
