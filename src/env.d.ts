declare namespace App {
  interface Locals {
    /** Dashboard config loaded by src/middleware.ts for page requests. */
    dashboard: import("./lib/schema").DashboardData;
    /** Version of the config file the page was rendered from (see versionOf in src/lib/config.ts). */
    configVersion: string;
    /** Latest automatic check results, keyed by service id (see src/lib/health.ts). */
    health: Record<string, import("./lib/health").HealthResult>;
    /** Recent check results per service id, for the sparklines (see src/lib/history.ts). */
    history: Record<string, import("./lib/history").HistorySummary>;
    /** How editing is unlocked and who is signed in (see src/lib/auth.ts). */
    auth: import("./lib/auth").AuthInfo;
    /** The signed-in user, or null. Same as auth.user. */
    user: string | null;
  }
}
