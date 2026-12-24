import type { APIRoute } from "astro";
import { ConfigError, ConflictError, readVersionedConfig, writeConfig, type VersionedConfig } from "../../lib/config";
import { json } from "../../lib/http";

const MAX_BODY_BYTES = 1_000_000;

function failure(error: unknown, status: number) {
  if (error instanceof ConfigError) return json({ error: error.message }, status);
  console.error(error);
  return json({ error: "Could not access the config file. See the server log for details." }, 500);
}

const withVersion = (config: VersionedConfig, status = 200) => json(config, status, { etag: `"${config.version}"` });

/** The version named by an If-Match header ("abc", W/"abc" or *), or null when it's missing. */
function ifMatch(request: Request): string | null | "*" {
  const header = request.headers.get("if-match")?.trim();
  if (!header) return null;
  if (header === "*") return "*";
  return header.replace(/^W\//, "").replace(/^"|"$/g, "");
}

/** The dashboard and its version (also sent as the ETag). */
export const GET: APIRoute = async () => {
  try {
    return withVersion(await readVersionedConfig());
  } catch (error) {
    return failure(error, 500);
  }
};

/**
 * Replaces the whole dashboard. JSON only: a cross-site page can't send that without CORS, which we don't allow.
 * Needs If-Match with the version the change was based on, so a stale copy can't overwrite newer changes.
 */
export const PUT: APIRoute = async ({ request }) => {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return json({ error: "Expected a JSON body" }, 415);
  }
  const expected = ifMatch(request);
  if (expected === null) {
    return json({ error: "Send the version you edited in an If-Match header (from the ETag of GET /api/config)." }, 428);
  }
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return json({ error: "Config is too large" }, 413);

  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    return json({ error: "Body is not valid JSON" }, 400);
  }

  try {
    return withVersion(await writeConfig(input, expected === "*" ? undefined : expected));
  } catch (error) {
    if (error instanceof ConflictError) {
      return json({ error: error.message, ...error.current }, 409, { etag: `"${error.current.version}"` });
    }
    // Invalid input, or the file on disk is broken and must be fixed by hand first.
    return failure(error, 422);
  }
};
