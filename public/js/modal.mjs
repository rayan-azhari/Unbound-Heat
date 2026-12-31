/**
 * Accessible Dialog Manager:
 * - Replaces window.prompt (cleartext!) and window.confirm (blocked in HA Ingress iframes)
 * - Applies `inert` to background shell, traps Tab focus, and restores focus on close.
 */

let activeModalStack = [];

function setElInert(el, inert) {
  if (!el) return;
  if ("inert" in el) {
    el.inert = Boolean(inert);
  } else {
    el.setAttribute("aria-hidden", inert ? "true" : "false");
  }
}

function setShellInert(inert) {
  setElInert(document.querySelector(".app-shell"), inert);
}

function getVisibleFocusables(modal) {
  if (!modal || typeof modal.querySelectorAll !== "function") return [];
  return [
    ...modal.querySelectorAll(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    ),
  ].filter((el) => el.offsetParent !== null && !el.classList?.contains("hidden") && !el.closest?.(".hidden"));
}

export function trapFocusInModal(modal, e) {
  if (e.key !== "Tab" || !modal || modal.classList.contains("hidden")) return;
  const focusables = getVisibleFocusables(modal);
  if (focusables.length === 0) {
    e.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!active || (typeof modal.contains === "function" && !modal.contains(active))) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

export function openModalElement(modal, initialFocusEl = null) {
  if (!modal) return;
  let prevFocus = document.activeElement;
  for (let i = activeModalStack.length - 1; i >= 0; i--) {
    if (activeModalStack[i].modal === modal) {
      prevFocus = activeModalStack[i].prevFocus;
      activeModalStack.splice(i, 1);
    }
  }
  if (activeModalStack.length > 0) {
    setElInert(activeModalStack[activeModalStack.length - 1].modal, true);
  }
  activeModalStack.push({ modal, prevFocus });
  modal.classList.remove("hidden");
  setElInert(modal, false);
  setShellInert(true);
  setTimeout(() => {
    if (modal.classList.contains("hidden")) return;
    const focusTarget = (
      initialFocusEl
      && !initialFocusEl.disabled
      && initialFocusEl.offsetParent !== null
      && !initialFocusEl.classList?.contains("hidden")
      && !initialFocusEl.closest?.(".hidden")
    )
      ? initialFocusEl
      : (getVisibleFocusables(modal)[0] || modal.querySelector("input:not([disabled]), button:not([disabled])"));
    focusTarget?.focus();
  }, 20);
}

export function closeModalElement(modal) {
  if (!modal) return;
  modal.classList.add("hidden");
  setElInert(modal, false);
  let entry = null;
  for (let i = activeModalStack.length - 1; i >= 0; i--) {
    if (activeModalStack[i].modal === modal) {
      entry = activeModalStack.splice(i, 1)[0];
      break;
    }
  }
  if (activeModalStack.length === 0) {
    setShellInert(false);
  } else {
    setElInert(activeModalStack[activeModalStack.length - 1].modal, false);
  }
  if (entry?.prevFocus && typeof entry.prevFocus.focus === "function" && entry.prevFocus.isConnected !== false) {
    try { entry.prevFocus.focus(); } catch {}
  }
}

export function getTopModal() {
  return activeModalStack.length > 0 ? activeModalStack[activeModalStack.length - 1].modal : null;
}

export function openConfirmModal({ title = "Confirm", body = "", confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false } = {}) {
  const modal = document.getElementById("dialogModal");
  if (!modal) return Promise.resolve(false);
  return new Promise((resolve) => {
    const titleEl = document.getElementById("dialogModalTitle");
    const bodyEl = document.getElementById("dialogModalBody");
    const inputWrap = document.getElementById("dialogInputWrap");
    const errEl = document.getElementById("dialogError");
    const okBtn = document.getElementById("btnDialogConfirm");
    const cancelBtn = document.getElementById("btnDialogCancel");
    const closeBtn = document.getElementById("btnCloseDialog");
    const backdrop = document.getElementById("dialogBackdrop");
    const form = document.getElementById("dialogForm");

    titleEl.textContent = title;
    bodyEl.textContent = body;
    inputWrap.classList.add("hidden");
    errEl.classList.add("hidden");
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? "btn-primary btn-danger" : "btn-primary";
    cancelBtn.textContent = cancelLabel;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      form.removeEventListener("submit", onSubmit);
      cancelBtn.removeEventListener("click", onCancel);
      closeBtn.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onCancel);
      document.removeEventListener("keydown", onKey);
      closeModalElement(modal);
      resolve(val);
    };
    const onSubmit = (e) => { e.preventDefault(); finish(true); };
    const onCancel = () => finish(false);
    const onKey = (e) => { if (e.key === "Escape" && getTopModal() === modal) finish(false); };

    form.addEventListener("submit", onSubmit);
    cancelBtn.addEventListener("click", onCancel);
    closeBtn.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onCancel);
    document.addEventListener("keydown", onKey);
    openModalElement(modal, cancelBtn);
  });
}

export function openPassphraseModal({ title = "Enter Passphrase", body = "", placeholder = "Passphrase", minLength = 1, confirmLabel = "Continue" } = {}) {
  const modal = document.getElementById("dialogModal");
  if (!modal) return Promise.resolve(null);
  return new Promise((resolve) => {
    const titleEl = document.getElementById("dialogModalTitle");
    const bodyEl = document.getElementById("dialogModalBody");
    const inputWrap = document.getElementById("dialogInputWrap");
    const inputEl = document.getElementById("dialogInput");
    const errEl = document.getElementById("dialogError");
    const okBtn = document.getElementById("btnDialogConfirm");
    const cancelBtn = document.getElementById("btnDialogCancel");
    const closeBtn = document.getElementById("btnCloseDialog");
    const backdrop = document.getElementById("dialogBackdrop");
    const form = document.getElementById("dialogForm");

    titleEl.textContent = title;
    bodyEl.textContent = body;
    inputWrap.classList.remove("hidden");
    inputEl.value = "";
    inputEl.placeholder = placeholder;
    const lblText = placeholder || title || "Passphrase";
    inputEl.setAttribute("aria-label", lblText);
    const labelEl = document.getElementById("dialogInputLabel");
    if (labelEl) labelEl.textContent = lblText;
    errEl.textContent = "";
    errEl.classList.add("hidden");
    okBtn.textContent = confirmLabel;
    okBtn.className = "btn-primary";
    cancelBtn.textContent = "Cancel";

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      inputEl.value = "";
      form.removeEventListener("submit", onSubmit);
      cancelBtn.removeEventListener("click", onCancel);
      closeBtn.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onCancel);
      document.removeEventListener("keydown", onKey);
      closeModalElement(modal);
      resolve(val);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const val = inputEl.value;
      if (val.length < minLength) {
        errEl.textContent = `Passphrase must be at least ${minLength} characters.`;
        errEl.classList.remove("hidden");
        inputEl.focus();
        return;
      }
      finish(val);
    };
    const onCancel = () => finish(null);
    const onKey = (e) => { if (e.key === "Escape" && getTopModal() === modal) finish(null); };

    form.addEventListener("submit", onSubmit);
    cancelBtn.addEventListener("click", onCancel);
    closeBtn.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onCancel);
    document.addEventListener("keydown", onKey);
    openModalElement(modal, inputEl);
  });
}
