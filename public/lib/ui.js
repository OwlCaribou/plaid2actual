/** Shared UI pieces: page headers, cards, chips, fields, toasts, dialogs, busy buttons. */
import { h, mount } from "./dom.js";

export function pageHeader(title, description, ...actions) {
    return h("header", { class: "page-header" },
        h("div", { class: "page-header__text" },
            h("h1", {}, title),
            description && h("p", { class: "page-header__desc" }, description)),
        actions.length ? h("div", { class: "page-header__actions" }, actions) : null);
}

export function section(title, description, ...children) {
    return h("section", { class: "section" },
        title && h("div", { class: "section__head" },
            h("h2", {}, title),
            description && h("p", { class: "muted" }, description)),
        children);
}

/**
 * A small (i) button that shows or hides a short note, for detail that shouldn't be on the page all the time.
 * @param {string} text the note
 */
let tipCount = 0;
export function infoTip(text) {
    const note = h("span", { class: "info-tip__text", id: `info-tip-${++tipCount}`, hidden: true }, text);
    const button = h("button", { class: "info-tip__btn", type: "button", "aria-label": "More information", "aria-expanded": "false", "aria-controls": note.id }, "i");
    button.addEventListener("click", () => {
        note.hidden = !note.hidden;
        button.setAttribute("aria-expanded", String(!note.hidden));
    });
    return h("span", { class: "info-tip" }, button, note);
}

export function card(...children) {
    return h("div", { class: "card" }, children);
}

/** The kinds of message, chip and toast. They name CSS classes (`callout--warn`, `chip--ok`, ...), so a typo is unstyled. */
export const Kind = Object.freeze({ OK: "ok", WARN: "warn", DANGER: "danger", INFO: "info", NEUTRAL: "neutral" });

/** A status chip. kind: one of Kind. */
export function chip(kind, text) {
    return h("span", { class: `chip chip--${kind}` }, text);
}

export function emptyState(title, text, action) {
    return h("div", { class: "empty" }, h("h3", {}, title), text && h("p", { class: "muted" }, text), action);
}

export function callout(kind, ...children) {
    return h("div", { class: `callout callout--${kind}`, role: kind === Kind.DANGER ? "alert" : null }, children);
}

export function link(href, text) {
    return h("a", { href }, text);
}

export function externalLink(href, text) {
    return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
}

export function button(text, onClick, { kind = "secondary", type = "button", id } = {}) {
    return h("button", { class: `btn btn--${kind}`, type, onClick, id }, text);
}

/** Label + control + optional hint, with the label tied to the control. */
export function field({ id, label, hint, control }) {
    control.id = id;
    if (hint) control.setAttribute("aria-describedby", `${id}-hint`);
    return h("div", { class: "field" },
        h("label", { for: id }, label),
        control,
        hint && h("p", { class: "field__hint", id: `${id}-hint` }, hint));
}

/** Shows an error (or clears it) in a form's error slot. */
export function errorSlot() {
    const el = h("p", { class: "form-error", role: "alert", hidden: true });
    return {
        el,
        show(message) {
            el.textContent = message;
            el.hidden = !message;
        },
        clear() {
            el.textContent = "";
            el.hidden = true;
        },
    };
}

/** Disable a button and show progress while `fn` runs. Returns fn's result. */
export async function busy(btn, label, fn) {
    const original = btn.textContent;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.textContent = label;
    try {
        return await fn();
    } finally {
        btn.disabled = false;
        btn.removeAttribute("aria-busy");
        btn.textContent = original;
    }
}

// --- Toasts -------------------------------------------------------------------------------------

function toastRegion() {
    let region = document.getElementById("toasts");
    if (!region) {
        region = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
        document.body.append(region);
    }
    return region;
}

/** A short message in the corner. kind: Kind.OK or Kind.INFO (plain), or Kind.DANGER (red, stays longer). */
export function toast(message, kind = Kind.OK) {
    const el = h("div", { class: `toast toast--${kind}`, role: kind === Kind.DANGER ? "alert" : "status" }, message);
    toastRegion().append(el);
    setTimeout(() => {
        el.classList.add("toast--leaving");
        setTimeout(() => el.remove(), 300);
    }, Math.max(kind === Kind.DANGER ? 8000 : 4000, String(message).length * 70)); // long messages stay long enough to read
}

// --- Dialogs ------------------------------------------------------------------------------------

/**
 * Ask for confirmation in a modal. With `acknowledge`, the confirm button stays disabled until the
 * checkbox with that label is ticked.
 * @returns {Promise<boolean>}
 */
export function confirmDialog({ title, body, confirmLabel = "Confirm", danger = false, acknowledge }) {
    return new Promise((resolve) => {
        const check = acknowledge && h("input", { type: "checkbox", id: "dialog-ack" });
        const confirmBtn = h("button", { class: `btn ${danger ? "btn--danger" : "btn--primary"}`, type: "submit", value: "confirm", disabled: Boolean(acknowledge) }, confirmLabel);
        const dialog = h("dialog", { class: "dialog", "aria-labelledby": "dialog-title" },
            h("form", { method: "dialog", class: "dialog__form" },
                h("h2", { id: "dialog-title" }, title),
                h("div", { class: "dialog__body" }, body),
                check && h("label", { class: "check", for: "dialog-ack" }, check, h("span", {}, acknowledge)),
                h("div", { class: "dialog__actions" },
                    h("button", { class: "btn btn--secondary", type: "submit", value: "cancel" }, "Cancel"),
                    confirmBtn)));
        check?.addEventListener("change", () => {
            confirmBtn.disabled = !check.checked;
        });
        dialog.addEventListener("close", () => {
            resolve(dialog.returnValue === "confirm");
            dialog.remove();
        });
        document.body.append(dialog);
        dialog.showModal();
    });
}

/** A loading placeholder for a page or section. */
export function loading(text = "Loading…") {
    return h("div", { class: "loading", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), text);
}

/** Render an error in place of a page or section. */
export function loadError(message, retry) {
    return callout(Kind.DANGER, h("p", {}, message), retry && button("Try again", retry));
}

export { h, mount };
