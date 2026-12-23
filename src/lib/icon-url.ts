// Shared by the server render and the editor script: where a service's icon is served from.

/** FNV-1a: a tiny hash so the URL changes whenever the icon setting (or, for favicons, the service URL) changes. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** URL of a service's icon, or null when it has none (the card shows its first letter). */
export function serviceIconUrl(service: { id: string; url: string; icon?: string }): string | null {
  if (!service.icon) return null;
  const version = shortHash(`${service.icon}\n${service.icon === "favicon" ? service.url : ""}`);
  return `/api/icon?service=${encodeURIComponent(service.id)}&v=${version}`;
}

/** URL to preview an icon value in the editor before it's saved. */
export function previewIconUrl(icon: string, serviceUrl: string): string {
  return `/api/icon?preview=${encodeURIComponent(icon)}&url=${encodeURIComponent(serviceUrl)}`;
}
