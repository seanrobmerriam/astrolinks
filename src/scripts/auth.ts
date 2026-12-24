// Sign in, sign out, and the "editing is turned off" explanation.
// The editor script calls requestSignIn() when a save is refused because the
// session has expired, then retries the save.

const signInDialog = document.querySelector<HTMLDialogElement>("#sign-in-dialog");
const helpDialog = document.querySelector<HTMLDialogElement>("#editing-help-dialog");

let pending: ((signedIn: boolean) => void) | null = null;

function settle(signedIn: boolean) {
  const resolve = pending;
  pending = null;
  resolve?.(signedIn);
}

/** Opens the sign-in dialog. Resolves true once signed in, false if the dialog is closed. */
export function requestSignIn(): Promise<boolean> {
  if (!signInDialog) return Promise.resolve(false);
  settle(false);
  const form = signInDialog.querySelector("form")!;
  form.reset();
  signInDialog.querySelector("[data-field='sign-in-error']")!.textContent = "";
  signInDialog.returnValue = "";
  signInDialog.showModal();
  return new Promise((resolve) => {
    pending = resolve;
  });
}

if (signInDialog) {
  const form = signInDialog.querySelector("form")!;
  const error = signInDialog.querySelector<HTMLElement>("[data-field='sign-in-error']")!;
  const submit = form.querySelector<HTMLButtonElement>("button[type='submit']")!;

  form.addEventListener("submit", async (event) => {
    event.preventDefault(); // keep the dialog open until the password is accepted
    const password = (form.elements.namedItem("password") as HTMLInputElement).value;
    submit.disabled = true;
    error.textContent = "";
    try {
      const response = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (response.ok) {
        signInDialog.close("signed-in");
        return;
      }
      const body = await response.json().catch(() => null);
      error.textContent = body?.error ?? `The server answered ${response.status}.`;
    } catch {
      error.textContent = "The server could not be reached.";
    } finally {
      submit.disabled = false;
    }
  });

  signInDialog.addEventListener("close", () => settle(signInDialog.returnValue === "signed-in"));
}

for (const dialog of [signInDialog, helpDialog]) {
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

document.addEventListener("click", async (event) => {
  const target = event.target as Element;
  const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
  switch (action) {
    case "sign-in":
      // Reload so the page renders the editor for the signed-in user.
      if (await requestSignIn()) window.location.reload();
      break;
    case "sign-out":
      await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
      window.location.reload();
      break;
    case "editing-help":
      helpDialog?.showModal();
      break;
    case "close-dialog":
      // The editor script handles its own dialogs; this covers the ones here.
      if (target.closest("#sign-in-dialog, #editing-help-dialog")) target.closest("dialog")?.close();
      break;
  }
});
