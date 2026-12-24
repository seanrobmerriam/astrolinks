import type { APIRoute } from "astro";
import { getDockerContainers } from "../../../lib/docker";
import { json } from "../../../lib/http";

/** Every container with its state, CPU, memory and network rates. Separate from /api/docker so the stats bar's polling stays small. */
export const GET: APIRoute = async () => {
  const result = await getDockerContainers();
  return json(result, result.ok ? 200 : 503);
};
