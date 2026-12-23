// Edit mode: reorder services, bookmarks and bookmark groups.
//
// - Pointer: drag the grip handle (pointer events, so touch screens work).
//   The item itself moves as you drag, marked with a ring, so you see where
//   it will land. Bookmarks can be dropped into another group.
// - Keyboard: Space on a handle picks the item up, the arrow keys move it
//   (Left / Right move a bookmark to the previous / next group), Space drops
//   it and Escape puts it back.
// - Buttons: Move up / Move down on each item.
//
// The new order is read back from the page and saved through the editor's
// commit(), like every other edit. Dropping an item where it started saves nothing.

export type Kind = "service" | "bookmark" | "group";

/** One item in the new order. Bookmarks also say which group they're in now and which they came from. */
export interface OrderEntry {
  id: string;
  groupId?: string;
  fromGroup?: string;
}

export interface ReorderHooks {
  /** Applies a new order to the editor's data and saves it. */
  apply(kind: Kind, order: OrderEntry[], movedLabel: string, focusSelector: string): void;
  announce(message: string): void;
}

const MOVING_CLASSES = ["ring-2", "ring-primary", "rounded-md", "relative", "z-10"];

const itemSelector: Record<Kind, string> = {
  service: "[data-service-list] > li[data-id]",
  bookmark: "[data-bookmark-list] > li[data-id]",
  group: "[data-bookmark-groups] > [data-group-id]",
};

function itemOf(handle: Element, kind: Kind): HTMLElement | null {
  return handle.closest<HTMLElement>(kind === "group" ? "[data-group-id]" : "li[data-id]");
}

function labelOf(item: HTMLElement, kind: Kind) {
  const field = kind === "service" ? "name" : kind === "bookmark" ? "label" : "title";
  return item.querySelector(`[data-field="${field}"]`)?.textContent?.trim() ?? "Item";
}

/** Items of the same kind in the item's own list (for bookmarks, its group). */
function siblings(item: HTMLElement, kind: Kind): HTMLElement[] {
  const list = item.parentElement!;
  return [...list.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.matches(itemSelector[kind]));
}

/** Snapshot of the current order, read from the page. */
function readOrder(kind: Kind): OrderEntry[] {
  if (kind === "bookmark") {
    return [...document.querySelectorAll<HTMLElement>("[data-bookmark-groups] > [data-group-id]")].flatMap((group) =>
      [...group.querySelectorAll<HTMLElement>(itemSelector.bookmark)].map((item) => ({
        id: item.dataset.id!,
        groupId: group.dataset.groupId,
        // The group it came from, so ids that repeat across groups stay apart.
        fromGroup: item.dataset.fromGroup ?? group.dataset.groupId,
      })),
    );
  }
  return [...document.querySelectorAll<HTMLElement>(itemSelector[kind])].map((item) =>
    kind === "group" ? { id: item.dataset.groupId! } : { id: item.dataset.id! },
  );
}

const sameOrder = (a: unknown[], b: unknown[]) => JSON.stringify(a) === JSON.stringify(b);

function positionText(item: HTMLElement, kind: Kind) {
  const list = siblings(item, kind);
  const where = `position ${list.indexOf(item) + 1} of ${list.length}`;
  if (kind !== "bookmark") return where;
  const group = item.closest<HTMLElement>("[data-group-id]");
  return `${where} in ${group?.querySelector("[data-field='title']")?.textContent?.trim() ?? "this group"}`;
}

function focusSelectorFor(item: HTMLElement, kind: Kind) {
  if (kind === "group") return `[data-group-id="${item.dataset.groupId}"] [data-drag-handle]`;
  const group = item.closest<HTMLElement>("[data-group-id]")?.dataset.groupId;
  return kind === "bookmark"
    ? `[data-group-id="${group}"] li[data-id="${item.dataset.id}"] [data-drag-handle]`
    : `li[data-id="${item.dataset.id}"] [data-drag-handle]`;
}

export function initReorder(hooks: ReorderHooks) {
  interface Moving {
    item: HTMLElement;
    kind: Kind;
    handle: HTMLElement;
    before: ReturnType<typeof readOrder>;
    /** Where the item started, to put it back on cancel. */
    home: { parent: Element; next: Element | null };
    pointerId?: number;
  }
  let moving: Moving | null = null;

  function start(handle: HTMLElement, pointerId?: number): Moving | null {
    const kind = handle.dataset.dragHandle as Kind;
    const item = itemOf(handle, kind);
    if (!item) return null;
    if (kind === "bookmark") {
      for (const group of document.querySelectorAll<HTMLElement>("[data-bookmark-groups] > [data-group-id]")) {
        for (const link of group.querySelectorAll<HTMLElement>(itemSelector.bookmark)) link.dataset.fromGroup = group.dataset.groupId;
      }
    }
    item.classList.add(...MOVING_CLASSES);
    handle.setAttribute("aria-pressed", "true");
    return { item, kind, handle, before: readOrder(kind), home: { parent: item.parentElement!, next: item.nextElementSibling }, pointerId };
  }

  function finish(save: boolean) {
    if (!moving) return;
    const { item, kind, handle, before, home } = moving;
    moving = null;
    item.classList.remove(...MOVING_CLASSES);
    handle.removeAttribute("aria-pressed");
    const label = labelOf(item, kind);
    if (!save) {
      home.parent.insertBefore(item, home.next);
      hooks.announce(`Move cancelled. ${label} is back at ${positionText(item, kind)}.`);
      handle.focus();
      return;
    }
    const after = readOrder(kind);
    if (sameOrder(before, after)) {
      hooks.announce(`${label} wasn't moved.`);
      return;
    }
    hooks.apply(kind, after, `${label} moved to ${positionText(item, kind)}`, focusSelectorFor(item, kind));
  }

  /** Moves the item one step: within its list, or for bookmarks across groups. */
  function step(direction: "up" | "down" | "previous-group" | "next-group") {
    if (!moving) return;
    const { item, kind } = moving;
    const list = siblings(item, kind);
    const index = list.indexOf(item);
    if (direction === "up" && index > 0) list[index - 1].before(item);
    else if (direction === "down" && index < list.length - 1) list[index + 1].after(item);
    else if (kind === "bookmark" && direction !== "up" && direction !== "down") {
      const groups = [...document.querySelectorAll<HTMLElement>("[data-bookmark-groups] > [data-group-id]")];
      const current = groups.indexOf(item.closest<HTMLElement>("[data-group-id]")!);
      const target = groups[current + (direction === "next-group" ? 1 : -1)];
      if (!target) return;
      target.querySelector("[data-bookmark-list]")!.append(item);
    } else return;
    moving.handle.focus();
    hooks.announce(`${labelOf(item, kind)}, ${positionText(item, kind)}`);
  }

  // ------------------------------------------------------------ keyboard

  // Capture phase, so Escape here doesn't also reach the editor's "leave edit mode" handler.
  document.addEventListener(
    "keydown",
    (event) => {
      const handle = (event.target as Element).closest?.<HTMLElement>("[data-drag-handle]");
      if (!handle || !document.documentElement.hasAttribute("data-editing")) return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        if (moving) finish(true);
        else {
          moving = start(handle);
          if (moving)
            hooks.announce(
              `Picked up ${labelOf(moving.item, moving.kind)}, ${positionText(moving.item, moving.kind)}. Use the arrow keys to move it.`,
            );
        }
        return;
      }
      if (!moving) return;
      const keys: Record<string, Parameters<typeof step>[0]> = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: moving.kind === "bookmark" ? "previous-group" : "up",
        ArrowRight: moving.kind === "bookmark" ? "next-group" : "down",
      };
      if (event.key in keys) {
        event.preventDefault();
        step(keys[event.key]);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation(); // don't leave edit mode
        finish(false);
      }
    },
    true,
  );

  document.addEventListener("focusout", (event) => {
    // Tabbing away while carrying an item puts it down where it is.
    if (moving && moving.pointerId === undefined && event.target === moving.handle) {
      window.setTimeout(() => {
        if (moving && document.activeElement !== moving.handle) finish(true);
      });
    }
  });

  // ------------------------------------------------------------ pointer

  document.addEventListener("pointerdown", (event) => {
    const handle = (event.target as Element).closest<HTMLElement>("[data-drag-handle]");
    if (!handle || event.button !== 0 || moving || !document.documentElement.hasAttribute("data-editing")) return;
    event.preventDefault();
    moving = start(handle, event.pointerId);
    handle.setPointerCapture(event.pointerId);
  });

  document.addEventListener("pointermove", (event) => {
    if (!moving || event.pointerId !== moving.pointerId) return;
    const { item, kind } = moving;
    // The candidate lists: the item's own, or for bookmarks the list of whichever group is under the pointer.
    let list: Element = item.parentElement!;
    if (kind === "bookmark") {
      const group = document
        .elementsFromPoint(event.clientX, event.clientY)
        .map((el) => el.closest("[data-group-id]"))
        .find(Boolean);
      const target = group?.querySelector("[data-bookmark-list]");
      if (target) list = target;
    }
    const others = [...list.children].filter(
      (el): el is HTMLElement => el !== item && el instanceof HTMLElement && el.matches(itemSelector[kind]),
    );
    // Insert before the first item whose middle is past the pointer (rows for lists, reading order for grids).
    const before = others.find((other) => {
      const box = other.getBoundingClientRect();
      if (kind === "bookmark") return event.clientY < box.top + box.height / 2;
      return event.clientY < box.top || (event.clientY <= box.bottom && event.clientX < box.left + box.width / 2);
    });
    if (before) {
      if (item.nextElementSibling !== before) list.insertBefore(item, before);
    } else {
      const last = others.at(-1);
      if (last && last.nextElementSibling !== item) last.after(item);
      else if (!last && item.parentElement !== list) list.prepend(item);
    }
  });

  const endPointer = (event: PointerEvent, save: boolean) => {
    if (!moving || event.pointerId !== moving.pointerId) return;
    finish(save);
  };
  document.addEventListener("pointerup", (event) => endPointer(event, true));
  document.addEventListener("pointercancel", (event) => endPointer(event, false));
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && moving?.pointerId !== undefined) {
        event.stopPropagation();
        finish(false);
      }
    },
    true,
  );

  // ------------------------------------------------------------ buttons

  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-action='move-up'], [data-action='move-down']");
    if (!button || moving) return;
    const kind = button.dataset.kind as Kind;
    const handle = itemOf(button, kind)?.querySelector<HTMLElement>(`[data-drag-handle="${kind}"]`);
    if (!handle) return;
    moving = start(handle);
    if (!moving) return;
    step(button.dataset.action === "move-up" ? "up" : "down");
    finish(true);
  });
}
