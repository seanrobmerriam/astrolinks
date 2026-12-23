// Dashboard edit mode: add, edit and remove services and bookmarks.
// The server renders the page from config/astrolinks.yaml and embeds the same
// data as JSON; every change is saved with PUT /api/config. Markup comes from
// the <template> elements that Services.astro and Bookmarks.astro render, so the
// client never duplicates the components' class lists.
import { createId } from "../lib/id";
import type { Appearance, Bookmark, BookmarkGroup, DashboardData, Service, ServiceStatus } from "../lib/schema";
import { requestSignIn } from "./auth";
import { previewIconUrl, serviceIconUrl } from "../lib/icon-url";
import { slugify, uniqueId } from "../lib/slug";
import { applyHealth, refreshHealth } from "./health";
import { refreshIcons } from "./icons";
import { initReorder } from "./reorder";

const root = document.documentElement;
const dataElement = document.getElementById("dashboard-data")!;
let data: DashboardData = JSON.parse(dataElement.textContent!);
/** Last state the server confirmed; restored when a save fails. */
let confirmed: DashboardData = structuredClone(data);
/** Version of the config file that `confirmed` came from; sent with each save so stale saves are refused. */
let version = dataElement.dataset.version ?? "";

/** The server refused a save because the file changed somewhere else. */
class ConflictError extends Error {
  constructor(readonly current: { data: DashboardData; version: string }) {
    super("The dashboard was changed somewhere else.");
  }
}

// ---------------------------------------------------------------- helpers

function query<T extends Element = HTMLElement>(selector: string, scope: ParentNode = document): T {
  const el = scope.querySelector<T>(selector);
  if (!el) throw new Error(`Astrolinks editor: missing element ${selector}`);
  return el;
}

function cloneTemplate(name: string): HTMLElement {
  const template = query<HTMLTemplateElement>(`template[data-template="${name}"]`);
  return template.content.firstElementChild!.cloneNode(true) as HTMLElement;
}

function setText(scope: ParentNode, field: string, text: string) {
  const el = scope.querySelector(`[data-field="${field}"]`);
  if (el) el.textContent = text;
}

function setLabel(scope: ParentNode, action: string, label: string) {
  const el = scope.querySelector(`[data-action="${action}"]`);
  el?.setAttribute("aria-label", label);
  el?.setAttribute("title", label);
}

/** Updates the accessible names of an item's move controls. */
function setMoveLabels(scope: ParentNode, kind: string, name: string) {
  const handle = scope.querySelector(`[data-drag-handle="${kind}"]`);
  handle?.setAttribute("aria-label", `Move ${name}`);
  handle?.setAttribute("title", `Drag to move ${name}`);
  for (const direction of ["up", "down"]) {
    const button = scope.querySelector(`[data-action="move-${direction}"][data-kind="${kind}"]`);
    button?.setAttribute("aria-label", `Move ${name} ${direction}`);
    button?.setAttribute("title", `Move ${name} ${direction}`);
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function announce(message: string) {
  setText(document, "status-message", message);
}

// ---------------------------------------------------------------- render

function renderService(service: Service): HTMLElement {
  const item = cloneTemplate("service");
  item.dataset.id = service.id;
  query<HTMLAnchorElement>("[data-service-link]", item).href = service.url;
  setText(item, "initial", service.name.charAt(0).toUpperCase());
  const icon = query<HTMLImageElement>("[data-field='icon']", item);
  const iconUrl = serviceIconUrl(service);
  if (iconUrl) icon.src = iconUrl;
  else icon.removeAttribute("src");
  query("[data-service-icon]", item).dataset.icon = iconUrl ? "loading" : "none";
  setText(item, "name", service.name);
  setText(item, "description", service.description);
  setText(item, "host", hostOf(service.url));

  // Container figures are filled in by scripts/stats.ts on its next refresh.
  if (service.container) item.dataset.container = service.container;
  else delete item.dataset.container;
  const containerStats = query("[data-field='container-stats']", item);
  containerStats.hidden = !service.container;
  containerStats.textContent = service.container ? `container ${service.container}` : "";

  // The badge itself is filled in by applyHealth() once the card is in the page.
  item.dataset.check = String(service.check);
  item.dataset.manualStatus = service.status;

  setMoveLabels(item, "service", service.name);
  setLabel(item, "edit-service", `Edit ${service.name}`);
  setLabel(item, "remove-service", `Remove ${service.name}`);
  return item;
}

function renderBookmark(bookmark: Bookmark): HTMLElement {
  const item = cloneTemplate("bookmark");
  item.dataset.id = bookmark.id;
  query<HTMLAnchorElement>("[data-bookmark-link]", item).href = bookmark.url;
  setText(item, "label", bookmark.label);
  setMoveLabels(item, "bookmark", bookmark.label);
  setLabel(item, "edit-bookmark", `Edit ${bookmark.label}`);
  setLabel(item, "remove-bookmark", `Remove ${bookmark.label}`);
  return item;
}

function renderGroup(group: BookmarkGroup): HTMLElement {
  const card = cloneTemplate("bookmark-group");
  card.dataset.groupId = group.id;
  setText(card, "title", group.title);
  setLabel(card, "add-bookmark", `Add bookmark to ${group.title}`);
  setMoveLabels(card, "group", group.title);
  query("[data-bookmark-list]", card).replaceChildren(...group.links.map(renderBookmark));
  return card;
}

function render() {
  applyAppearance(data.appearance);
  const list = query("[data-service-list]");
  const addTile = query("[data-add-tile]", list);
  list.replaceChildren(...data.services.map(renderService), addTile);

  query("[data-bookmark-groups]").replaceChildren(...data.bookmarkGroups.map(renderGroup));

  applyHealth(); // badges and the "n of m online" count
  refreshIcons();
  // Lets the search apply its filter to the redrawn cards.
  document.dispatchEvent(new CustomEvent("dashboard:rendered"));
  query("#services [data-section-meta]").textContent = `${data.services.length} total`;
  query("#bookmarks [data-section-meta]").textContent = `${data.bookmarkGroups.length} groups`;
}

function focusAfterRender(selector?: string) {
  const target = (selector && document.querySelector<HTMLElement>(selector)) || query("[data-action='toggle-edit']");
  target.focus();
}

function showSaveError(message: string) {
  setText(document, "save-error", message);
  query("[data-save-error]").hidden = false;
}

function hideSaveError() {
  query("[data-save-error]").hidden = true;
}

async function save(snapshot: DashboardData): Promise<DashboardData> {
  let response: Response;
  try {
    response = await fetch("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json", "if-match": `"${version}"` },
      body: JSON.stringify(snapshot),
    });
  } catch {
    throw new Error("The server could not be reached.");
  }
  const body = await response.json().catch(() => null);
  // The session expired or was signed out elsewhere: keep the change, sign in again, and retry.
  if (response.status === 401 && (await requestSignIn())) return save(snapshot);
  if (response.status === 409 && body?.data) throw new ConflictError(body);
  if (!response.ok) throw new Error(body?.error ?? `The server answered ${response.status}.`);
  // Queued saves chain on the version this save produced.
  version = body.version;
  return body.data as DashboardData;
}

// Saves run one at a time, in order, so an older save can't land after a newer one.
let saving: Promise<void> = Promise.resolve();
// Bumped when a save fails. Saves queued before the failure contain the change
// that was just undone, so they are dropped instead of sent.
let generation = 0;

/** Shows the change right away, then saves it; on failure the last saved state comes back. */
function commit(message: string, focusSelector?: string) {
  render();
  focusAfterRender(focusSelector);
  const snapshot = structuredClone(data);
  const queuedIn = generation;
  saving = saving.then(async () => {
    if (queuedIn !== generation) return;
    try {
      confirmed = await save(snapshot);
      // New or changed URLs get checked right away instead of at the next poll.
      void refreshHealth();
      hideSaveError();
      announce(message);
    } catch (error) {
      generation++;
      if (error instanceof ConflictError) {
        // Show what's on the server now rather than a copy that can no longer be saved.
        confirmed = error.current.data;
        version = error.current.version;
        data = structuredClone(confirmed);
        render();
        focusAfterRender();
        showSaveError("The dashboard was changed somewhere else, so it was reloaded. Your last change wasn't saved.");
        return;
      }
      data = structuredClone(confirmed);
      render();
      focusAfterRender();
      showSaveError(`Couldn't save, so your unsaved changes were undone.\n${(error as Error).message}`);
    }
  });
}

// ---------------------------------------------------------------- edit mode

function setEditing(on: boolean) {
  root.toggleAttribute("data-editing", on);
  setText(document, "edit-label", on ? "Done" : "Edit");
  announce(on ? "Edit mode on" : "Edit mode off");
  if (on) void loadSuggestions();
  else query("[data-discovery]").hidden = true;
}

// ---------------------------------------------------------------- Docker discovery

interface Suggestion {
  container: string;
  service: Omit<Service, "id">;
}

let suggestions: Suggestion[] = [];

function renderSuggestions() {
  const banner = query("[data-discovery]");
  // Hide ones that were added or ignored since they were fetched.
  suggestions = suggestions.filter(
    (s) => !(data.ignoredContainers ?? []).includes(s.container) && !data.services.some((service) => service.container === s.container),
  );
  query("[data-suggestion-list]", banner).replaceChildren(
    ...suggestions.map((suggestion) => {
      const item = cloneTemplate("suggestion");
      item.dataset.container = suggestion.container;
      setText(item, "suggestion-name", `${suggestion.service.name} (${suggestion.container})`);
      setText(item, "suggestion-url", suggestion.service.url);
      setLabel(item, "add-suggestion", `Add ${suggestion.service.name}`);
      setLabel(item, "ignore-suggestion", `Ignore ${suggestion.service.name}`);
      return item;
    }),
  );
  banner.hidden = suggestions.length === 0 || !root.hasAttribute("data-editing");
}

async function loadSuggestions() {
  try {
    const response = await fetch("/api/discovery", { cache: "no-store" });
    suggestions = response.ok ? (await response.json()).suggestions : [];
  } catch {
    suggestions = []; // Docker unavailable: no banner, nothing else changes.
  }
  renderSuggestions();
}

function addSuggestion(container: string) {
  const suggestion = suggestions.find((s) => s.container === container);
  if (!suggestion) return;
  const id = uniqueId(slugify(suggestion.service.name), new Set(data.services.map((s) => s.id)));
  data.services.push({ ...suggestion.service, id });
  commit(`Added ${suggestion.service.name}`, `[data-id="${id}"] [data-action="edit-service"]`);
  renderSuggestions();
}

function ignoreSuggestion(container: string) {
  const suggestion = suggestions.find((s) => s.container === container);
  data.ignoredContainers = [...new Set([...(data.ignoredContainers ?? []), container])];
  commit(`Ignored ${suggestion?.service.name ?? container}`);
  renderSuggestions();
}

// ---------------------------------------------------------------- dialogs

const serviceDialog = query<HTMLDialogElement>("#service-dialog");
const bookmarkDialog = query<HTMLDialogElement>("#bookmark-dialog");
const confirmDialog = query<HTMLDialogElement>("#confirm-dialog");
const historyDialog = query<HTMLDialogElement>("#history-dialog");
const appearanceDialog = query<HTMLDialogElement>("#appearance-dialog");
// Work to run once a dialog has closed, so focus moves to the redrawn page
// instead of the (now replaced) button that opened the dialog.
const afterClose = new WeakMap<HTMLDialogElement, () => void>();
let pendingRemoval: (() => void) | null = null;

function openDialog(dialog: HTMLDialogElement) {
  afterClose.delete(dialog);
  dialog.showModal();
}

function formOf(dialog: HTMLDialogElement) {
  return query<HTMLFormElement>("form", dialog);
}

function field(form: HTMLFormElement, name: string) {
  return form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
}

function openServiceDialog(service?: Service) {
  const form = formOf(serviceDialog);
  form.reset();
  setText(serviceDialog, "dialog-title", service ? `Edit ${service.name}` : "Add service");
  field(form, "id").value = service?.id ?? "";
  field(form, "name").value = service?.name ?? "";
  field(form, "url").value = service?.url ?? "";
  field(form, "description").value = service?.description ?? "";
  // "auto" = check the URL; otherwise the status is set by hand.
  field(form, "status").value = !service || service.check ? "auto" : service.status;
  field(form, "icon").value = service?.icon ?? "";
  field(form, "container").value = service?.container ?? "";
  void suggestContainers();
  updateIconPreview();
  openDialog(serviceDialog);
}

/** Offers running container names in the Container field. */
async function suggestContainers() {
  try {
    const result = await (await fetch("/api/docker/containers", { cache: "no-store" })).json();
    if (!result.ok) return;
    const names = (result.containers as { name: string }[]).map((c) => c.name).sort();
    query("#container-names").replaceChildren(...names.map((name) => new Option(name, name)));
  } catch {
    // No Docker: the field still takes a typed name.
  }
}

// Live preview of the Icon field; the server fetches the icon (signed-in users only).
const iconPreview = query("[data-icon-preview]", serviceDialog);
const iconPreviewImage = query<HTMLImageElement>("img", iconPreview);
let previewTimer: number | undefined;

function updateIconPreview() {
  window.clearTimeout(previewTimer);
  const form = formOf(serviceDialog);
  const icon = field(form, "icon").value.trim();
  if (!icon) {
    iconPreviewImage.removeAttribute("src");
    iconPreview.dataset.icon = "none";
    return;
  }
  iconPreview.dataset.icon = "loading";
  previewTimer = window.setTimeout(() => {
    iconPreviewImage.src = previewIconUrl(icon, field(form, "url").value.trim());
  }, 400);
}

iconPreviewImage.addEventListener("load", () => (iconPreview.dataset.icon = "loaded"));
iconPreviewImage.addEventListener("error", () => (iconPreview.dataset.icon = "failed"));
field(formOf(serviceDialog), "icon").addEventListener("input", updateIconPreview);
field(formOf(serviceDialog), "url").addEventListener("change", updateIconPreview);

function openBookmarkDialog(groupId: string, bookmark?: Bookmark) {
  const form = formOf(bookmarkDialog);
  form.reset();
  setText(bookmarkDialog, "dialog-title", bookmark ? `Edit ${bookmark.label}` : "Add bookmark");
  const groupSelect = field(form, "groupId") as HTMLSelectElement;
  groupSelect.replaceChildren(...data.bookmarkGroups.map((g) => new Option(g.title, g.id)));
  groupSelect.value = groupId;
  field(form, "id").value = bookmark?.id ?? "";
  field(form, "originalGroupId").value = groupId;
  field(form, "label").value = bookmark?.label ?? "";
  field(form, "url").value = bookmark?.url ?? "";
  openDialog(bookmarkDialog);
}

function confirmRemoval(message: string, onConfirm: () => void, { title = "Remove item?", action = "Remove" } = {}) {
  setText(confirmDialog, "dialog-title", title);
  query("button[type='submit']", confirmDialog).textContent = action;
  setText(confirmDialog, "confirm-message", message);
  pendingRemoval = onConfirm;
  openDialog(confirmDialog);
}

formOf(serviceDialog).addEventListener("submit", (event) => {
  const form = event.currentTarget as HTMLFormElement;
  const values = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const id = values.id || createId();
  const check = values.status === "auto";
  const existing = data.services.find((s) => s.id === id);
  const service: Service = {
    // Keep settings the dialog doesn't show (checkUrl, timeoutMs, …).
    ...existing,
    id,
    name: values.name.trim(),
    url: values.url.trim(),
    description: values.description.trim(),
    check,
    // Keep the previous hand-set status when switching to automatic checks.
    status: check ? (existing?.status ?? "online") : (values.status as ServiceStatus),
  };
  const icon = values.icon?.trim();
  if (icon) service.icon = icon;
  else delete service.icon;
  const container = values.container?.trim().replace(/^\//, "");
  if (container) service.container = container;
  else delete service.container;
  afterClose.set(serviceDialog, () => {
    const index = data.services.findIndex((s) => s.id === service.id);
    if (index >= 0) data.services[index] = service;
    else data.services.push(service);
    commit(index >= 0 ? `Saved ${service.name}` : `Added ${service.name}`, `[data-id="${service.id}"] [data-action="edit-service"]`);
  });
});

formOf(bookmarkDialog).addEventListener("submit", (event) => {
  const form = event.currentTarget as HTMLFormElement;
  const values = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const bookmark: Bookmark = { id: values.id || createId(), label: values.label.trim(), url: values.url.trim() };
  afterClose.set(bookmarkDialog, () => {
    const original = data.bookmarkGroups.find((g) => g.id === values.originalGroupId);
    const target = data.bookmarkGroups.find((g) => g.id === values.groupId);
    if (!target) return;

    const existing = original?.links.findIndex((l) => l.id === bookmark.id) ?? -1;
    if (original && existing >= 0 && original === target) {
      original.links[existing] = bookmark;
    } else {
      // New bookmark, or one moved to another group.
      if (original && existing >= 0) original.links.splice(existing, 1);
      target.links.push(bookmark);
    }
    commit(existing >= 0 ? `Saved ${bookmark.label}` : `Added ${bookmark.label}`, `[data-id="${bookmark.id}"] [data-action="edit-bookmark"]`);
  });
});

formOf(confirmDialog).addEventListener("submit", () => {
  if (pendingRemoval) afterClose.set(confirmDialog, pendingRemoval);
  pendingRemoval = null;
});

for (const dialog of [serviceDialog, bookmarkDialog, confirmDialog, historyDialog, appearanceDialog]) {
  // Only a submit (Save / Remove) leaves work queued; Cancel, Esc and a
  // backdrop click close the dialog without changing anything.
  dialog.addEventListener("close", () => {
    const work = afterClose.get(dialog);
    afterClose.delete(dialog);
    work?.();
  });

  // Backdrop click closes the dialog where closedby="any" is not supported yet.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

// ---------------------------------------------------------------- appearance

/** Shows the accent and density on the page (Layout.astro sets them on first render). */
function applyAppearance(appearance: Appearance | undefined) {
  root.dataset.accent = appearance?.accent ?? "amber";
  root.dataset.density = appearance?.density ?? "comfortable";
}

function openAppearance() {
  const form = formOf(appearanceDialog);
  field(form, "accent").value = data.appearance?.accent ?? "amber";
  field(form, "density").value = data.appearance?.density ?? "comfortable";
  openDialog(appearanceDialog);
}

formOf(appearanceDialog).addEventListener("submit", (event) => {
  const values = Object.fromEntries(new FormData(event.currentTarget as HTMLFormElement)) as Record<string, string>;
  afterClose.set(appearanceDialog, () => {
    data.appearance = { accent: values.accent as Appearance["accent"], density: values.density as Appearance["density"] };
    commit("Saved the appearance", "[data-action='show-appearance']");
  });
});

// ---------------------------------------------------------------- history

interface BackupInfo {
  name: string;
  takenAt: string;
  sizeBytes: number;
}

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

async function openHistory() {
  const list = query("[data-backup-list]", historyDialog);
  list.replaceChildren();
  setText(historyDialog, "history-message", "Loading…");
  openDialog(historyDialog);
  try {
    const response = await fetch("/api/config/backups", { cache: "no-store" });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error ?? `The server answered ${response.status}.`);
    const backups = body.backups as BackupInfo[];
    setText(historyDialog, "history-message", backups.length ? "" : "There are no earlier versions yet.");
    list.replaceChildren(
      ...backups.map((backup) => {
        const item = cloneTemplate("backup");
        const when = new Date(backup.takenAt).toLocaleString();
        setText(item, "backup-time", when);
        setText(item, "backup-size", sizeText(backup.sizeBytes));
        const button = query<HTMLButtonElement>("[data-action='restore-backup']", item);
        button.dataset.name = backup.name;
        button.dataset.when = when;
        button.setAttribute("aria-label", `Restore the version from ${when}`);
        return item;
      }),
    );
  } catch (error) {
    setText(historyDialog, "history-message", `Couldn't load earlier versions. ${(error as Error).message}`);
  }
}

function restore(name: string, when: string) {
  historyDialog.close();
  confirmRemoval(
    `Replace the dashboard with the version from ${when}? The current version is kept as a backup.`,
    () => {
      // Restores go through the same queue as saves, after any save still in flight.
      saving = saving.then(async () => {
        try {
          const response = await fetch(`/api/config/backups/${encodeURIComponent(name)}/restore`, { method: "POST" });
          const body = await response.json().catch(() => null);
          if (!response.ok) throw new Error(body?.error ?? `The server answered ${response.status}.`);
          generation++;
          confirmed = body.data;
          version = body.version;
          data = structuredClone(confirmed);
          render();
          focusAfterRender();
          hideSaveError();
          announce(`Restored the version from ${when}`);
        } catch (error) {
          showSaveError(`Couldn't restore that version.\n${(error as Error).message}`);
        }
      });
    },
    { title: "Restore this version?", action: "Restore" },
  );
}

// ---------------------------------------------------------------- actions

function findService(id: string | undefined) {
  return data.services.find((s) => s.id === id);
}

function findBookmark(groupId: string | undefined, id: string | undefined) {
  const group = data.bookmarkGroups.find((g) => g.id === groupId);
  return { group, bookmark: group?.links.find((l) => l.id === id) };
}

document.addEventListener("click", (event) => {
  const target = event.target as Element;
  const editing = root.hasAttribute("data-editing");
  const itemId = target.closest<HTMLElement>("li[data-id]")?.dataset.id;
  const groupId = target.closest<HTMLElement>("[data-group-id]")?.dataset.groupId;

  // In edit mode a click on a card or bookmark edits it instead of opening the link.
  if (editing && target.closest("[data-service-link]")) {
    event.preventDefault();
    const service = findService(itemId);
    if (service) openServiceDialog(service);
    return;
  }
  if (editing && target.closest("[data-bookmark-link]")) {
    event.preventDefault();
    const { bookmark } = findBookmark(groupId, itemId);
    if (bookmark && groupId) openBookmarkDialog(groupId, bookmark);
    return;
  }

  const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
  switch (action) {
    case "toggle-edit":
      setEditing(!editing);
      break;
    case "dismiss-error":
      hideSaveError();
      break;
    case "close-dialog":
      target.closest("dialog")?.close();
      break;
    case "add-service":
      openServiceDialog();
      break;
    case "add-suggestion":
    case "ignore-suggestion": {
      const container = target.closest<HTMLElement>("li[data-container]")?.dataset.container;
      if (container) (action === "add-suggestion" ? addSuggestion : ignoreSuggestion)(container);
      break;
    }
    case "show-appearance":
      openAppearance();
      break;
    case "show-history":
      void openHistory();
      break;
    case "restore-backup": {
      const button = target.closest<HTMLElement>("[data-action='restore-backup']")!;
      restore(button.dataset.name ?? "", button.dataset.when ?? "");
      break;
    }
    case "edit-service": {
      const service = findService(itemId);
      if (service) openServiceDialog(service);
      break;
    }
    case "remove-service": {
      const service = findService(itemId);
      if (!service) break;
      confirmRemoval(`Remove ${service.name} from your services?`, () => {
        data.services = data.services.filter((s) => s.id !== service.id);
        commit(`Removed ${service.name}`, "[data-action='add-service']");
      });
      break;
    }
    case "add-bookmark":
      if (groupId) openBookmarkDialog(groupId);
      break;
    case "edit-bookmark": {
      const { bookmark } = findBookmark(groupId, itemId);
      if (bookmark && groupId) openBookmarkDialog(groupId, bookmark);
      break;
    }
    case "remove-bookmark": {
      const { group, bookmark } = findBookmark(groupId, itemId);
      if (!group || !bookmark) break;
      confirmRemoval(`Remove ${bookmark.label} from ${group.title}?`, () => {
        group.links = group.links.filter((l) => l.id !== bookmark.id);
        commit(`Removed ${bookmark.label}`, `[data-group-id="${group.id}"] [data-action='add-bookmark']`);
      });
      break;
    }
  }
});

// Esc leaves edit mode when no dialog is open (an open dialog handles Esc itself).
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && root.hasAttribute("data-editing") && !document.querySelector("dialog[open]")) {
    setEditing(false);
  }
});

// ---------------------------------------------------------------- reordering

initReorder({
  announce,
  apply(kind, order, message, focusSelector) {
    if (kind === "service") {
      const byId = new Map(data.services.map((s) => [s.id, s]));
      data.services = order.map((entry) => byId.get(entry.id)).filter((s): s is Service => Boolean(s));
    } else if (kind === "group") {
      const byId = new Map(data.bookmarkGroups.map((g) => [g.id, g]));
      data.bookmarkGroups = order.map((entry) => byId.get(entry.id)).filter((g): g is BookmarkGroup => Boolean(g));
    } else {
      const byKey = new Map(data.bookmarkGroups.flatMap((g) => g.links.map((l) => [`${g.id}/${l.id}`, l] as const)));
      for (const group of data.bookmarkGroups) {
        const taken = new Set<string>();
        group.links = order
          .filter((entry) => entry.groupId === group.id)
          .map((entry) => byKey.get(`${entry.fromGroup}/${entry.id}`))
          .filter((l): l is Bookmark => Boolean(l))
          .map((link) => {
            // A bookmark moved into a group that already has its id gets a new one.
            const id = uniqueId(link.id, taken);
            taken.add(id);
            return id === link.id ? link : { ...link, id };
          });
      }
    }
    commit(message, focusSelector);
  },
});
