/**
 * WAI-ARIA roving keyboard navigation (ArrowLeft/ArrowRight/Home/End + roving tabindex="0/-1")
 * for tablist & radiogroup widgets.
 * - Horizontal tablists ignore ArrowUp/ArrowDown so vertical page scrolling is never hijacked.
 * - Radiogroups move focus & roving tabindex without firing live POST .click() on intermediate arrow steps.
 */

export function computeRovingNextIndex(key, currentIndex, count, { orientation = "horizontal" } = {}) {
  if (count <= 0) return -1;
  const allowHoriz = orientation !== "vertical";
  const allowVert = orientation !== "horizontal";
  if ((allowHoriz && key === "ArrowRight") || (allowVert && key === "ArrowDown")) {
    return (currentIndex + 1) % count;
  }
  if ((allowHoriz && key === "ArrowLeft") || (allowVert && key === "ArrowUp")) {
    return (currentIndex - 1 + count) % count;
  }
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

function getRovingItems(container) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const role = container.getAttribute?.("role");
  const itemSelector = role === "tablist" ? '[role="tab"]' : '[role="radio"]';
  return [...container.querySelectorAll(itemSelector)].filter(
    (el) => !el.disabled && !el.hidden && !el.classList?.contains("hidden") && el.offsetParent !== null
  );
}

export function syncRovingTabindex(container, focusedItem = null) {
  const items = getRovingItems(container);
  if (items.length === 0) return null;
  let active = focusedItem && items.includes(focusedItem) ? focusedItem : null;
  if (!active) {
    active = items.find(
      (el) =>
        el.getAttribute?.("aria-selected") === "true" ||
        el.getAttribute?.("aria-checked") === "true" ||
        el.classList?.contains("active")
    ) || items[0];
  }
  for (const el of items) {
    el.setAttribute?.("tabindex", el === active ? "0" : "-1");
  }
  return active;
}

export function syncAllRovingTabindexes(rootEl) {
  if (!rootEl || typeof rootEl.querySelectorAll !== "function") return;
  for (const container of rootEl.querySelectorAll('[role="tablist"], [role="radiogroup"]')) {
    syncRovingTabindex(container);
  }
}

export function bindRovingKeyNavigation(rootEl) {
  if (!rootEl || typeof rootEl.addEventListener !== "function") return;
  syncAllRovingTabindexes(rootEl);

  rootEl.addEventListener("keydown", (e) => {
    const container = e.target?.closest?.('[role="tablist"], [role="radiogroup"]');
    if (!container) return;
    const role = container.getAttribute?.("role");
    const items = getRovingItems(container);
    const currentItem = items.includes(e.target)
      ? e.target
      : e.target?.closest?.(role === "tablist" ? '[role="tab"]' : '[role="radio"]');
    const curIdx = items.indexOf(currentItem);
    if (curIdx < 0) return;

    const ariaOrient = container.getAttribute?.("aria-orientation");
    const orientation = ariaOrient === "vertical"
      ? "vertical"
      : (ariaOrient === "horizontal" ? "horizontal" : (role === "tablist" ? "horizontal" : "both"));

    const nextIdx = computeRovingNextIndex(e.key, curIdx, items.length, { orientation });
    if (nextIdx < 0 || nextIdx === curIdx) return;
    e.preventDefault();
    const target = items[nextIdx];
    syncRovingTabindex(container, target);
    target.focus();

    // Tablists auto-activate local navigation views unless opted out; radiogroups require Enter/Space
    // so arrowing across live-POST controls (#modeSegmented/#presenceSegmented/#empcPresetSeg) never fires intermediate POSTs.
    const manual = container.hasAttribute?.("data-roving-manual") || role === "radiogroup";
    if (!manual) {
      target.click();
    }
  });

  rootEl.addEventListener("click", (e) => {
    const container = e.target?.closest?.('[role="tablist"], [role="radiogroup"]');
    if (!container) return;
    const role = container.getAttribute?.("role");
    const item = e.target?.closest?.(role === "tablist" ? '[role="tab"]' : '[role="radio"]');
    if (item) syncRovingTabindex(container, item);
  });

  rootEl.addEventListener("focusout", (e) => {
    const container = e.target?.closest?.('[role="tablist"], [role="radiogroup"]');
    if (!container) return;
    if (e.relatedTarget && typeof container.contains === "function" && container.contains(e.relatedTarget)) {
      return;
    }
    // Restore roving tabindex="0" to the truly checked/selected item when focus leaves without activating
    syncRovingTabindex(container);
  });
}
