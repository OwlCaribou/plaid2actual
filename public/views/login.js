/** First visit: create the password. Afterwards: log in with it. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { callout, errorSlot, field, busy, Kind } from "../lib/ui.js";

const MIN_PASSWORD = 10;

export function renderLogin({ setupRequired, locked = false, onDone, onAccountExists }) {
    const error = errorSlot();
    const password = h("input", { type: "password", autocomplete: setupRequired ? "new-password" : "current-password", required: true, minlength: setupRequired ? MIN_PASSWORD : null });
    const confirm = setupRequired && h("input", { type: "password", autocomplete: "new-password", required: true });
    const submit = h("button", { class: "btn btn--primary", type: "submit" }, setupRequired ? "Create password" : "Log in");

    const form = h("form", { class: "form", novalidate: true },
        field({ id: "password", label: "Password", hint: setupRequired ? `At least ${MIN_PASSWORD} characters.` : null, control: password }),
        confirm && field({ id: "password-confirm", label: "Confirm password", control: confirm }),
        error.el,
        h("div", { class: "form__actions" }, submit));

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        if (setupRequired) {
            if (password.value.length < MIN_PASSWORD) return error.show(`Use at least ${MIN_PASSWORD} characters.`);
            if (password.value !== confirm.value) return error.show("The passwords don't match.");
        } else if (!password.value) {
            return error.show("Enter your password.");
        }
        try {
            await busy(submit, setupRequired ? "Creating…" : "Logging in…", () =>
                api("POST", setupRequired ? "/api/setup" : "/api/login", { password: password.value }));
            onDone();
        } catch (err) {
            // The password was created meanwhile (e.g. in another tab): switch to logging in.
            if (setupRequired && err.status === 409) return onAccountExists();
            error.show(err.message);
            password.select();
        }
    });

    queueMicrotask(() => password.focus());

    return h("div", { class: "auth" },
        h("div", { class: "auth__card" },
            h("div", { class: "auth__brand" },
                h("div", { class: "wordmark" }, "plaid", h("span", { class: "wordmark__arrow", "aria-hidden": "true" }, "→"), "actual"),
                h("h1", {}, setupRequired ? "Create your password" : "Welcome back"),
                h("p", { class: "muted" }, setupRequired
                    ? "This password encrypts your Plaid and Actual credentials and your linked banks."
                    : "Enter your password to manage your bank imports.")),
            h("div", { class: "card" },
                setupRequired && callout(Kind.WARN,
                    h("p", {}, h("strong", {}, "There is no way to reset this password. "),
                        "It's the only key to your saved credentials, so store it somewhere safe, like a password manager. If it's lost, you'll have to set everything up again, and on Plaid's Trial plan linking your banks again uses new connections."),
                    h("p", {}, "After plaid2actual restarts, imports wait until you log in once.")),
                locked && callout(Kind.INFO, h("p", {}, "plaid2actual restarted, so imports are paused. Log in to unlock your saved credentials and resume them.")),
                form)));
}
