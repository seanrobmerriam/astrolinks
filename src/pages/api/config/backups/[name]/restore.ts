import type { APIRoute } from "astro";
import { ConfigError, restoreBackup } from "../../../../../lib/config";
import { json } from "../../../../../lib/http";

/** Restores a backup, after backing up the current file. Open editor tabs get a 409 on their next save and reload. */
export const POST: APIRoute = async ({ params, locals }) => {
  if (!locals.user) return json({ error: "Sign in to restore a backup." }, 401);
  let name = params.name ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep it as sent; it won't match any backup.
  }
  try {
    const restored = await restoreBackup(name);
    return json(restored, 200, { etag: `"${restored.version}"` });
  } catch (error) {
    if (error instanceof ConfigError) return json({ error: error.message }, 422);
    console.error(error);
    return json({ error: "Could not restore the backup. See the server log for details." }, 500);
  }
};
