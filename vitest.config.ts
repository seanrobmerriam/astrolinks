/// <reference types="vitest/config" />
// Tests run with the same Vite setup as the app (aliases, astro/zod, …).
import { getViteConfig } from "astro/config";

export default getViteConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // Config tests change process.env.ASTROLINKS_CONFIG; keep each file in its own worker.
    pool: "forks",
  },
});
