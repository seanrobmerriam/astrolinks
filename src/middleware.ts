import { defineMiddleware } from "astro:middleware";
import { authSettings, logAuthModeOnce, resolveUser } from "./lib/auth";
import { ConfigError, readConfig, readVersionedConfig } from "./lib/config";
import { getServiceHealth, startScheduler } from "./lib/health";
import { getHistory, startHistory } from "./lib/history";
import { json } from "./lib/http";

/** API paths that work without signing in, even on a private dashboard. */
const PUBLIC_API = new Set(["/api/health", "/api/login", "/api/logout"]);

/** True when the Origin header, if any, names this site. Browsers always send it on writes. */
function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // Compare with the Host header the browser sent: Astro only puts it in the
  // request URL for domains listed in security.allowedDomains.
  const hosts = [request.headers.get("host"), request.headers.get("x-forwarded-host")?.split(",")[0].trim(), url.host];
  return hosts.some((candidate) => candidate && candidate.toLowerCase() === host.toLowerCase());
}

// For every request: works out who is signed in and guards the write API.
// For page requests: loads the dashboard config and the latest service check
// results; components read them from Astro.locals. Checks never delay the page:
// it shows the cached results, and the browser fetches fresh ones.
export const onRequest = defineMiddleware(async (context, next) => {
  logAuthModeOnce();
  // The first request starts the background status checks and their history (once per process).
  startHistory();
  startScheduler(async () => (await readConfig()).services);

  const { request, url } = context;
  const settings = authSettings();
  let clientAddress: string | undefined;
  try {
    clientAddress = context.clientAddress;
  } catch {
    // Not available when prerendering; there is no client then.
  }
  const auth = await resolveUser(request, clientAddress, settings);
  context.locals.auth = auth;
  context.locals.user = auth.user;

  if (url.pathname.startsWith("/api/")) {
    const isWrite = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (isWrite && !sameOrigin(request, url)) {
      return json({ error: "This request came from another site." }, 403);
    }
    if (PUBLIC_API.has(url.pathname)) return next();
    if (isWrite && !auth.user) {
      if (auth.mode === "off") {
        return json({ error: "Editing is turned off. Set ASTROLINKS_PASSWORD_HASH on the server to enable it." }, 403);
      }
      return json({ error: "Sign in to make changes." }, 401);
    }
    if (settings.private && !auth.user) return json({ error: "Sign in to view this dashboard." }, 401);
    return next();
  }

  if (settings.private && !auth.user && url.pathname !== "/signin") return context.rewrite("/signin");
  if (url.pathname === "/signin") return next();

  try {
    const { data, version } = await readVersionedConfig();
    context.locals.dashboard = data;
    context.locals.configVersion = version;
    context.locals.health = await getServiceHealth(context.locals.dashboard.services);
    context.locals.history = await getHistory(context.locals.dashboard.services);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return new Response(`Astrolinks could not load its config.\n\n${error.message}\n\nFix the problem above and reload this page.\n`, {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return next();
});
