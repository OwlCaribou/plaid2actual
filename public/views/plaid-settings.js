/** Plaid settings: keys, environment, countries, connection limit, OAuth redirect URI. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, card, field, errorSlot, busy, toast, callout, externalLink } from "../lib/ui.js";

export async function render(ctx) {
    const s = await api("GET", "/api/settings/plaid");
    const error = errorSlot();

    const envChoice = (value, label) =>
        h("label", {}, h("input", { type: "radio", name: "plaid-env", value, checked: s.env === value }), h("span", {}, label));
    const env = h("div", { class: "segmented", role: "radiogroup", "aria-labelledby": "plaid-env-label" },
        envChoice("production", "Production"), envChoice("sandbox", "Sandbox"));
    const envHint = h("p", { class: "field__hint" });
    const updateEnvHint = () => {
        const chosen = env.querySelector("input:checked")?.value;
        envHint.textContent = chosen === "sandbox"
            ? "Plaid's test banks with fake transactions. Use your Sandbox secret."
            : chosen === "production"
                ? "Your real banks, including on Plaid's free Trial plan. Use your Production secret."
                : "Choose where your banks come from.";
    };
    env.addEventListener("change", updateEnvHint);
    updateEnvHint();

    const clientId = h("input", { type: "text", value: s.clientId, autocomplete: "off", spellcheck: "false" });
    const secret = h("input", { type: "password", autocomplete: "new-password", placeholder: s.hasSecret ? "Saved. Leave blank to keep it." : "" });
    const countries = h("input", { type: "text", value: s.countryCodes.join(", "), autocomplete: "off", spellcheck: "false" });
    const limit = h("input", { type: "number", value: String(s.itemLimit), step: "1", min: "-1", inputmode: "numeric" });
    const redirect = h("input", { type: "url", value: s.redirectUri, placeholder: "https://", autocomplete: "off" });

    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save Plaid settings");
    const form = h("form", { class: "form" },
        h("div", { class: "field" }, h("span", { id: "plaid-env-label", style: "font-weight:600;font-size:0.9rem" }, "Environment"), env, envHint),
        field({ id: "plaid-client-id", label: "Client ID", control: clientId }),
        field({ id: "plaid-secret", label: "Secret", hint: "Must be the secret for the environment above. It's stored encrypted and never shown again.", control: secret }),
        field({ id: "plaid-countries", label: "Bank countries", hint: "Two-letter codes, separated by commas, e.g. US, CA.", control: countries }),
        field({ id: "plaid-limit", label: "Connection limit", hint: "How many bank logins your Plaid plan allows: 10 on the Trial plan. Use -1 for no limit. Only used for warnings.", control: limit }),
        h("details", { class: "advanced", open: Boolean(s.redirectUri) },
            h("summary", {}, "OAuth on phones"),
            field({ id: "plaid-redirect", label: "Redirect URI", hint: "Only needed to link OAuth banks (like Chase) from a phone. Add the same address under Allowed redirect URIs in the Plaid Dashboard.", control: redirect })),
        error.el,
        h("div", { class: "form__actions" }, save));

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        const chosen = env.querySelector("input:checked")?.value;
        if (!chosen) return error.show("Choose Production or Sandbox.");
        if (s.env && chosen !== s.env && !secret.value) {
            secret.focus();
            return error.show(`Enter your ${chosen === "production" ? "Production" : "Sandbox"} secret: each environment has its own.`);
        }
        await busy(save, "Saving…", async () => {
            try {
                await api("PUT", "/api/settings/plaid", {
                    env: chosen,
                    clientId: clientId.value,
                    secret: secret.value,
                    countryCodes: countries.value,
                    itemLimit: Number(limit.value),
                    redirectUri: redirect.value,
                });
                toast("Plaid settings saved.");
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });

    return h("div", { style: "display:grid;gap:var(--s6)" },
        h("header", { class: "page-header" }, h("div", { class: "page-header__text" },
            h("h1", {}, "Plaid settings"),
            h("p", { class: "page-header__desc" }, "Your keys from ", externalLink("https://dashboard.plaid.com/developers/keys", "Plaid Dashboard → Developers → Keys"), ". plaid2actual uses your own Plaid account."))),
        s.env && callout("info", h("p", {}, "Production and Sandbox keep separate banks and mappings. Switching shows the other environment's banks.")),
        card(form));
}
