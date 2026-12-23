import type { APIRoute } from "astro";
import { ConfigError, readConfig } from "../../lib/config";
import { checkIntervalMs, getServiceHealth } from "../../lib/health";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/**
 * Latest check results keyed by service id: status, latency and a short detail
 * only. Waits only for services that have never been checked.
 */
export const GET: APIRoute = async () => {
  try {
    const { services } = await readConfig();
    const health = await getServiceHealth(services, { waitForNew: true });
    const results = Object.fromEntries(
      Object.entries(health).map(([id, { status, latencyMs, detail }]) => [id, { status, latencyMs, detail }]),
    );
    return json({ results, intervalMs: checkIntervalMs() });
  } catch (error) {
    if (error instanceof ConfigError) return json({ error: error.message }, 500);
    throw error;
  }
};
