// Swaps a service card's first-letter tile for its icon once the icon has
// loaded, and keeps the letter when there is no icon or it fails to load.
// Works for cards rendered later by the editor too.

function update(img: HTMLImageElement) {
  const box = img.closest<HTMLElement>("[data-service-icon]");
  if (!box) return;
  if (!img.getAttribute("src")) box.dataset.icon = "none";
  else if (img.complete) box.dataset.icon = img.naturalWidth > 0 ? "loaded" : "failed";
  else box.dataset.icon = "loading";
}

// load and error don't bubble, so listen in the capture phase.
for (const type of ["load", "error"]) {
  document.addEventListener(
    type,
    (event) => {
      if (event.target instanceof HTMLImageElement && event.target.matches("[data-service-icon] img")) update(event.target);
    },
    true,
  );
}

/** Re-reads every icon's state; the editor calls this after redrawing cards. */
export function refreshIcons() {
  document.querySelectorAll<HTMLImageElement>("[data-service-icon] img").forEach(update);
}

refreshIcons();
