/**
 * WAI-ARIA roving keyboard navigation (ArrowLeft/ArrowRight/Home/End) for tablist & radiogroup widgets.
 */

export function computeRovingNextIndex(key, currentIndex, count) {
  if (count <= 0) return -1;
  if (key === "ArrowRight" || key === "ArrowDown") return (currentIndex + 1) % count;
  if (key === "ArrowLeft" || key === "ArrowUp") return (currentIndex - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

export function bindRovingKeyNavigation(rootEl) {
  if (!rootEl || typeof rootEl.addEventListener !== "function") return;
  rootEl.addEventListener("keydown", (e) => {
    const container = e.target?.closest?.('[role="tablist"], [role="radiogroup"]');
    if (!container) return;
    const role = container.getAttribute("role");
    const itemSelector = role === "tablist" ? '[role="tab"]' : '[role="radio"]';
    const items = [...container.querySelectorAll(itemSelector)].filter((el) => !el.disabled && !el.classList.contains("hidden"));
    const curIdx = items.indexOf(e.target);
    if (curIdx < 0) return;
    const nextIdx = computeRovingNextIndex(e.key, curIdx, items.length);
    if (nextIdx < 0 || nextIdx === curIdx) return;
    e.preventDefault();
    const target = items[nextIdx];
    target.focus();
    target.click();
  });
}
