import type { APIRoute } from "astro";
import { listBackups } from "../../../lib/config";
import { json } from "../../../lib/http";

/** Backups of the config file, newest first. Only for users who may edit. */
export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user) return json({ error: "Sign in to see backups." }, 401);
  try {
    return json({ backups: await listBackups() });
  } catch (error) {
    console.error(error);
    return json({ error: "Could not read the backups folder. See the server log for details." }, 500);
  }
};
