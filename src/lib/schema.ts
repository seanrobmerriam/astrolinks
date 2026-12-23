// Shape and validation of the dashboard config (config/astrolinks.yaml).
// Used on the server for both the YAML file and the save API.
import { z } from "astro/zod";
import { slugify, uniqueId } from "./slug";

export const serviceStatuses = ["online", "degraded", "offline"] as const;
export type ServiceStatus = (typeof serviceStatuses)[number];

export interface Service {
  id: string;
  name: string;
  url: string;
  description: string;
  /** Check the URL automatically; when false, `status` is shown as set. */
  check: boolean;
  /** Status set by hand, shown when `check` is false. */
  status: ServiceStatus;
  /** Probe this URL instead of `url`, e.g. a /health endpoint. */
  checkUrl?: string;
  /** HTTP codes that count as up: 200, [200, 204] or "200-299, 401". */
  expectStatus?: ExpectStatus;
  /** How long a check waits for an answer, in milliseconds. */
  timeoutMs?: number;
  /** di:<name>, favicon, local:<file> or an image URL; left out shows the first letter. */
  icon?: string;
  /** Docker container behind the service, by name; its CPU and memory show on the card. */
  container?: string;
}

export type ExpectStatus = number | number[] | string;

export interface Bookmark {
  id: string;
  label: string;
  url: string;
}

export interface BookmarkGroup {
  id: string;
  title: string;
  links: Bookmark[];
}

export interface SearchSettings {
  /** Web search used when nothing on the dashboard matches, with {query} for the search words. */
  engine?: string;
}

export const accents = ["amber", "blue", "green", "violet", "rose"] as const;
export const densities = ["comfortable", "compact"] as const;
export type Accent = (typeof accents)[number];
export type Density = (typeof densities)[number];

/** Look of the dashboard on every device. Left out means amber and comfortable. */
export interface Appearance {
  accent?: Accent;
  density?: Density;
}

export interface DashboardData {
  services: Service[];
  bookmarkGroups: BookmarkGroup[];
  search?: SearchSettings;
  /** Containers whose Docker-label suggestions were dismissed in the editor. */
  ignoredContainers?: string[];
  appearance?: Appearance;
}

// Only http(s): anything else (javascript:, data:) would end up in an href.
const httpUrl = z
  .string()
  .trim()
  .refine((value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "must be a full URL starting with http:// or https://");

/**
 * Turns an expectStatus value (200, [200, 204] or "200-299, 401") into
 * inclusive ranges, or null when it isn't a valid list of HTTP codes.
 */
export function parseStatusRanges(value: ExpectStatus): [number, number][] | null {
  const parts = typeof value === "number" ? [String(value)] : Array.isArray(value) ? value.map(String) : value.split(",");
  const ranges: [number, number][] = [];
  for (const part of parts) {
    const match = /^\s*(\d{3})\s*(?:-\s*(\d{3})\s*)?$/.exec(part);
    if (!match) return null;
    const low = Number(match[1]);
    const high = Number(match[2] ?? match[1]);
    if (low < 100 || high > 599 || low > high) return null;
    ranges.push([low, high]);
  }
  return ranges.length > 0 ? ranges : null;
}

/** Checks a service icon's form (see src/lib/icons.ts); returns an error message or null. */
export function iconProblem(value: string): string | null {
  if (value === "favicon") return null;
  if (value.startsWith("di:")) return /^di:[a-z0-9][a-z0-9-]*$/.test(value) ? null : "di: icons are names like di:jellyfin";
  if (value.startsWith("local:")) {
    return /^local:[\w-][\w.-]*$/.test(value) && !value.includes("..") ? null : "local: icons are file names like local:router.png, without folders";
  }
  try {
    const { protocol } = new URL(value);
    if (protocol === "http:" || protocol === "https:") return null;
  } catch {}
  return "must be di:<name>, favicon, local:<file> or an http(s) URL";
}

const text = (max: number) => z.string().trim().min(1, "is required").max(max, `must be at most ${max} characters`);
// `id` may be left out when editing the file by hand; one is derived from the name.
const optionalId = z.string().trim().max(100, "must be at most 100 characters").optional();

const serviceSchema = z.object({
  id: optionalId,
  name: text(100),
  url: httpUrl,
  description: z.string().trim().max(200, "must be at most 200 characters").default(""),
  check: z.boolean().default(true),
  status: z.enum(serviceStatuses).default("online"),
  checkUrl: httpUrl.optional(),
  expectStatus: z
    .union([z.number().int(), z.array(z.number().int()).min(1).max(20), z.string().trim().max(100)])
    .optional()
    .refine((value) => value === undefined || parseStatusRanges(value) !== null, 'must be HTTP codes such as 200, [200, 204] or "200-299, 401"'),
  timeoutMs: z.number().int().min(500, "must be at least 500").max(60_000, "must be at most 60000").optional(),
  container: z
    .string()
    .trim()
    .regex(/^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "must be a container name, like jellyfin")
    .max(200, "must be at most 200 characters")
    .transform((name) => name.replace(/^\//, ""))
    .optional(),
  icon: z
    .string()
    .trim()
    .max(2048, "must be at most 2048 characters")
    .optional()
    .superRefine((value, ctx) => {
      const problem = value ? iconProblem(value) : null;
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
});

const bookmarkSchema = z.object({ id: optionalId, label: text(100), url: httpUrl });

const bookmarkGroupSchema = z.object({
  id: optionalId,
  title: text(100),
  links: z.array(bookmarkSchema).default([]),
});

const searchSchema = z.object({
  engine: httpUrl
    .refine((value) => value.includes("{query}"), "must contain {query} where the search words go, e.g. https://duckduckgo.com/?q={query}")
    .optional(),
});

const dashboardSchema = z.object({
  services: z.array(serviceSchema).default([]),
  bookmarkGroups: z.array(bookmarkGroupSchema).default([]),
  search: searchSchema.optional(),
  ignoredContainers: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
  appearance: z.object({ accent: z.enum(accents).optional(), density: z.enum(densities).optional() }).optional(),
});

/** Fills in missing ids and makes duplicates unique (`name`, `name-2`, …). */
function withIds<T extends { id?: string }>(items: T[], label: (item: T) => string): (T & { id: string })[] {
  const seen = new Set<string>();
  return items.map((item) => {
    const id = uniqueId(item.id || slugify(label(item)), seen);
    seen.add(id);
    return { ...item, id };
  });
}

function formatPath(path: PropertyKey[]) {
  return path.reduce<string>((out, key) => (typeof key === "number" ? `${out}[${key}]` : out ? `${out}.${String(key)}` : String(key)), "");
}

export type ParseResult = { ok: true; data: DashboardData } | { ok: false; error: string };

export function parseDashboard(input: unknown): ParseResult {
  const result = dashboardSchema.safeParse(input ?? {});
  if (!result.success) {
    const issues = result.error.issues.slice(0, 5).map((issue) => `${formatPath(issue.path) || "config"}: ${issue.message}`);
    return { ok: false, error: issues.join("\n") };
  }
  const { services, bookmarkGroups, search, ignoredContainers, appearance } = result.data;
  return {
    ok: true,
    data: {
      ...(appearance ? { appearance } : {}),
      ...(search ? { search } : {}),
      ...(ignoredContainers?.length ? { ignoredContainers: [...new Set(ignoredContainers)] } : {}),
      services: withIds(services, (s) => s.name),
      bookmarkGroups: withIds(bookmarkGroups, (g) => g.title).map((group) => ({
        ...group,
        links: withIds(group.links, (l) => l.label),
      })),
    },
  };
}
