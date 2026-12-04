// App-level feedback: one implementation for every page.
//
// The browser's own alert, confirm and prompt dialogs open chrome around the page: unstyled, untranslated,
// and they block the event loop. This module replaces them with the app's own toast and one confirm dialog,
// so any module can call toast(text) or `await confirmAction({...})`.

const TOAST_MS = 2600;

let toastEl = null;
let toastTimer = 0;

// One shared element, moved and reused: a second toast replaces the first instead of stacking.
// It is a manual popover so it paints in the top layer, above an open modal dialog and its scrim.
export function toast(text) {
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.className = "toast";
    toastEl.id = "toast";
    toastEl.setAttribute("role", "status");
    toastEl.popover = "manual";
    toastEl.addEventListener("click", () => { toastEl.hidden = true; hide(); });
    document.body.append(toastEl);
  }
  toastEl.textContent = text;
  toastEl.hidden = false;
  try { toastEl.showPopover(); } catch {}
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; hide(); }, TOAST_MS);
}

function hide() {
  try { if (toastEl.matches(":popover-open")) toastEl.hidePopover(); } catch {}
}

// One dialog, filled per action. It resolves true only on the OK button; Cancel, Escape and a backdrop
// tap all resolve false. Text is supplied by the caller, already translated.
let confirmEl = null;
let confirmResolve = null;

function buildConfirm() {
  confirmEl = document.createElement("dialog");
  confirmEl.className = "app-confirm";
  confirmEl.innerHTML = `
    <form method="dialog">
      <p data-confirm-message></p>
      <div class="confirm-foot">
        <button type="button" class="btn" data-confirm-cancel></button>
        <button type="button" class="btn btn-primary" data-confirm-ok></button>
      </div>
    </form>`;
  confirmEl.querySelector("[data-confirm-ok]").addEventListener("click", () => settleConfirm(true));
  confirmEl.querySelector("[data-confirm-cancel]").addEventListener("click", () => settleConfirm(false));
  // Escape closes natively; a backdrop tap is closed by the document listener in index.html. Neither
  // fires the OK handler, so `close` is the single path that resolves false.
  confirmEl.addEventListener("close", () => settleConfirm(false));
  document.body.append(confirmEl);
}

function settleConfirm(ok) {
  const resolve = confirmResolve;
  confirmResolve = null;
  if (confirmEl?.open) confirmEl.close();
  resolve?.(ok);
}

// `danger` paints the action as destructive and focuses Cancel, so Enter never confirms a deletion.
export function confirmAction({ message, okLabel, cancelLabel, danger = false }) {
  if (!confirmEl) buildConfirm();
  confirmEl.querySelector("[data-confirm-message]").textContent = message;
  const ok = confirmEl.querySelector("[data-confirm-ok]");
  ok.textContent = okLabel;
  ok.classList.toggle("btn-danger", danger);
  ok.classList.toggle("btn-primary", !danger);
  confirmEl.querySelector("[data-confirm-cancel]").textContent = cancelLabel;
  const answer = new Promise((resolve) => { confirmResolve = resolve; });
  if (!confirmEl.open) confirmEl.showModal();
  confirmEl.querySelector(danger ? "[data-confirm-cancel]" : "[data-confirm-ok]").focus();
  return answer;
}
