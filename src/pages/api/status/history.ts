import type { APIRoute } from "astro";
import { ConfigError, readConfig } from "../../../lib/config";
import { getHistory, historyWindow } from "../../../lib/history";
import { json } from "../../../lib/http";

/** Recent check results per service, for the sparklines. Separate from /api/status so the badge refresh stays small. */
export const GET: APIRoute = async () => {
  try {
    const { services } = await readConfig();
    return json({ history: await getHistory(services), now: Date.now(), ...historyWindow() });
  } catch (error) {
    if (error instanceof ConfigError) return json({ error: error.message }, 500);
    throw error;
  }
};
