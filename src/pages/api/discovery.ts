import type { APIRoute } from "astro";
import { readConfig } from "../../lib/config";
import { suggestServices } from "../../lib/discovery";
import { getDockerContainers } from "../../lib/docker";
import { json } from "../../lib/http";

/** Services suggested by Docker container labels, for the editor. Empty when Docker isn't available. */
export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user) return json({ error: "Sign in to see suggestions." }, 401);
  const [containers, dashboard] = await Promise.all([getDockerContainers(), readConfig()]);
  if (!containers.ok) return json({ suggestions: [] });
  return json({ suggestions: suggestServices(containers.containers, dashboard) });
};
