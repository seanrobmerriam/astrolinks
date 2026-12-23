import type { APIRoute } from "astro";
import { readConfig } from "../../lib/config";
import { getIcon, IconError } from "../../lib/icons";
import { iconProblem } from "../../lib/schema";

// Icons are shown with <img>, but the headers also keep a directly opened SVG from running scripts.
const SAFE_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "x-content-type-options": "nosniff",
};

const notFound = (message: string) =>
  new Response(message, { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SAFE_HEADERS } });

/**
 * A service's icon: /api/icon?service=<id>. Signed-in users can also preview
 * an icon value before saving it: /api/icon?preview=<icon>&url=<service url>.
 */
export const GET: APIRoute = async ({ url, locals }) => {
  let icon: string | undefined;
  let serviceUrl = "";
  const preview = url.searchParams.get("preview");
  if (preview !== null) {
    // Previews fetch any URL an editor types, so only editors may use them.
    if (!locals.user) return notFound("Sign in to preview icons.");
    icon = preview.trim();
    serviceUrl = url.searchParams.get("url") ?? "";
    if (icon === "favicon" && iconProblem(serviceUrl) !== null) return notFound("Enter the service URL first.");
  } else {
    const id = url.searchParams.get("service");
    const service = (await readConfig()).services.find((s) => s.id === id);
    if (!service) return notFound("No such service.");
    icon = service.icon;
    serviceUrl = service.url;
  }
  if (!icon) return notFound("This service has no icon.");

  try {
    const { type, body } = await getIcon(icon, serviceUrl);
    return new Response(new Uint8Array(body), {
      headers: {
        "content-type": type,
        // The page adds the icon's key to the URL, so a changed icon gets a new URL.
        "cache-control": preview === null ? "public, max-age=86400" : "no-store",
        ...SAFE_HEADERS,
      },
    });
  } catch (error) {
    if (error instanceof IconError) return notFound(error.message);
    throw error;
  }
};
