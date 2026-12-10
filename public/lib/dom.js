/**
 * Build DOM elements without innerHTML, so text from Plaid or Actual (bank and account names, errors) is never
 * interpreted as markup.
 *
 *   h("button", { class: "btn", onClick: save }, "Save")
 */
export function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value == null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "dataset") Object.assign(el.dataset, value);
        else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === "value") el.value = value;
        // As attributes, so the default state holds even when set before the element is attached.
        else if (key === "checked" || key === "selected") el.setAttribute(key, "");
        else el.setAttribute(key, value === true ? "" : String(value));
    }
    append(el, children);
    return el;
}

export function append(el, children) {
    for (const child of [children].flat(Infinity)) {
        if (child == null || child === false) continue;
        el.append(child instanceof Node ? child : String(child));
    }
    return el;
}

/** Replace an element's contents. */
export function mount(el, ...children) {
    el.replaceChildren();
    return append(el, children);
}
