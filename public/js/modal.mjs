/**
 * Accessible Dialog Manager:
 * - Replaces window.prompt (cleartext!) and window.confirm (blocked in HA Ingress iframes)
 * - Applies `inert` to background shell, traps Tab focus, and restores focus on close.
 */

let activeModalStack = [];

function setShellInert(inert) {
  const shell = document.querySelector(".app-shell");
  if (!shell) return;
  if ("inert" in shell) {
    shell.inert = Boolean(inert);
  } else {
    shell.setAttribute("aria-hidden", inert ? "true" : "false");
  }
}

export function trapFocusInModal(modal, e) {
  if (e.key !== "Tab" || !modal || modal.classList.contains("hidden")) return;
  const focusables = [
    ...modal.querySelectorAll(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    ),
  ].filter((el) => el.offsetParent !== null);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

export function openModalElement(modal, initialFocusEl = null) {
  if (!modal) return;
  const prevFocus = document.activeElement;
  activeModalStack.push({ modal, prevFocus });
  modal.classList.remove("hidden");
  setShellInert(true);
  setTimeout(() => (initialFocusEl || modal.querySelector("input, button"))?.focus(), 20);
}

export function closeModalElement(modal) {
  if (!modal) return;
  modal.classList.add("hidden");
  let entry = null;
  for (let i = activeModalStack.length - 1; i >= 0; i--) {
    if (activeModalStack[i].modal === modal) {
      entry = activeModalStack.splice(i, 1)[0];
      break;
    }
  }
  if (activeModalStack.length === 0) {
    setShellInert(false);
  }
  if (entry?.prevFocus && typeof entry.prevFocus.focus === "function") {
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
