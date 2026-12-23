// Search and keyboard launcher. The index is built from the rendered cards
// (data-id / data-field), not from the editor's JSON, which only signed-in
// users get. The editor fires "dashboard:rendered" after redrawing, and the
// current search is applied again.

import { matchesWords, normalize, queryWords, webSearchUrl as fillTemplate } from "../lib/search-match";

const MAX_OPTIONS = 8;

const box = document.querySelector<HTMLElement>("[data-search]");

interface Entry {
  kind: "service" | "bookmark";
  label: string;
  detail: string;
  href: string;
  text: string;
  element: HTMLElement;
}


function hostOf(href: string) {
  try {
    return new URL(href).host;
  } catch {
    return "";
  }
}

const fieldText = (scope: Element, field: string) => scope.querySelector(`[data-field="${field}"]`)?.textContent?.trim() ?? "";

function buildIndex(): Entry[] {
  const entries: Entry[] = [];
  for (const item of document.querySelectorAll<HTMLElement>("[data-service-list] li[data-id]")) {
    const href = item.querySelector<HTMLAnchorElement>("[data-service-link]")?.href ?? "";
    const label = fieldText(item, "name");
    const description = fieldText(item, "description");
    const host = fieldText(item, "host") || hostOf(href);
    entries.push({ kind: "service", label, detail: host, href, text: normalize(`${label} ${description} ${host}`), element: item });
  }
  for (const group of document.querySelectorAll<HTMLElement>("[data-bookmark-groups] [data-group-id]")) {
    const title = fieldText(group, "title");
    for (const item of group.querySelectorAll<HTMLElement>("li[data-id]")) {
      const href = item.querySelector<HTMLAnchorElement>("[data-bookmark-link]")?.href ?? "";
      const label = fieldText(item, "label");
      const host = hostOf(href);
      entries.push({ kind: "bookmark", label, detail: title || host, href, text: normalize(`${label} ${host} ${title}`), element: item });
    }
  }
  return entries;
}

if (box) {
  const input = box.querySelector<HTMLInputElement>("input")!;
  const list = box.querySelector<HTMLUListElement>("#search-results")!;
  const template = box.querySelector<HTMLTemplateElement>("template[data-template='search-option']")!;
  const count = box.querySelector<HTMLElement>("[data-field='search-count']")!;
  const engine = box.dataset.engine ?? "";

  let matches: Entry[] = [];
  let active = -1;
  let returnFocus: HTMLElement | null = null;

  const webSearchUrl = (query: string) => fillTemplate(engine, query);

  function setActive(index: number) {
    active = index;
    list.querySelectorAll<HTMLElement>("[role='option']").forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
    const option = index >= 0 ? list.children[index] : undefined;
    if (option) {
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  function option(id: string, label: string, detail: string) {
    const item = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    item.id = id;
    item.querySelector("[data-field='option-label']")!.textContent = label;
    item.querySelector("[data-field='option-detail']")!.textContent = detail;
    return item;
  }

  /** Filters the page and the match list for the current query. */
  function apply() {
    const query = input.value.trim();
    const words = queryWords(query);
    const entries = buildIndex();
    matches = words.length ? entries.filter((entry) => matchesWords(entry.text, words)) : [];

    for (const entry of entries) entry.element.hidden = words.length > 0 && !matches.includes(entry);
    for (const group of document.querySelectorAll<HTMLElement>("[data-bookmark-groups] [data-group-id]")) {
      const links = group.querySelectorAll<HTMLElement>("li[data-id]");
      group.hidden = words.length > 0 && [...links].every((link) => link.hidden);
    }
    // The "Add service" tile only makes sense without a filter.
    document.querySelector<HTMLElement>("[data-add-tile]")?.toggleAttribute("hidden", words.length > 0);

    const options = matches.slice(0, MAX_OPTIONS).map((entry, i) => option(`search-option-${i}`, entry.label, entry.detail));
    if (words.length && matches.length === 0 && engine) options.push(option("search-option-web", `Search the web for “${query}”`, hostOf(webSearchUrl(query))));
    list.replaceChildren(...options);
    const open = words.length > 0 && options.length > 0;
    list.hidden = !open;
    input.setAttribute("aria-expanded", String(open));
    setActive(open ? 0 : -1);

    count.textContent = !words.length ? "" : matches.length === 1 ? "1 match" : `${matches.length} matches`;
  }

  function openMatch(index: number) {
    const query = input.value.trim();
    const href = index < matches.length && index < MAX_OPTIONS ? matches[index].href : webSearchUrl(query);
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  }

  function clear() {
    input.value = "";
    apply();
  }

  input.addEventListener("input", apply);
  input.addEventListener("keydown", (event) => {
    const options = list.children.length;
    switch (event.key) {
      case "ArrowDown":
        if (options) setActive((active + 1) % options);
        event.preventDefault();
        break;
      case "ArrowUp":
        if (options) setActive((active - 1 + options) % options);
        event.preventDefault();
        break;
      case "Enter":
        if (input.value.trim()) openMatch(Math.max(0, active));
        event.preventDefault();
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        clear();
        input.blur();
        returnFocus?.focus();
        returnFocus = null;
        break;
    }
  });
  input.addEventListener("focus", () => {
    if (input.value.trim()) apply();
  });
  input.addEventListener("blur", () => {
    // Let a click on an option land first.
    window.setTimeout(() => {
      if (document.activeElement !== input) list.hidden = true;
      input.setAttribute("aria-expanded", String(!list.hidden));
    }, 150);
  });
  list.addEventListener("mousedown", (event) => event.preventDefault()); // keep focus in the input
  list.addEventListener("click", (event) => {
    const item = (event.target as Element).closest("[role='option']");
    if (item) openMatch([...list.children].indexOf(item));
  });

  const isTyping = (element: Element | null) =>
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLElement && element.isContentEditable);

  document.addEventListener("keydown", (event) => {
    const slash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey;
    const commandK = event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey;
    if (!slash && !commandK) return;
    if (document.activeElement === input) {
      if (commandK) event.preventDefault();
      return;
    }
    if (isTyping(document.activeElement) || document.querySelector("dialog[open]") || document.documentElement.hasAttribute("data-editing")) return;
    event.preventDefault();
    returnFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    input.focus();
    input.select();
  });

  document.addEventListener("dashboard:rendered", () => {
    if (input.value.trim()) apply();
  });
}
