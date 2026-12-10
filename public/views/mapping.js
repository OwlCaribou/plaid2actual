/** Account mapping: which bank account imports into which Actual account. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, card, emptyState, errorSlot, busy, toast, callout } from "../lib/ui.js";
import { mask } from "../lib/format.js";

export async function render(ctx) {
    const status = await api("GET", "/api/status");
    if (!status.plaidConfigured || !status.actualConfigured) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("Finish your settings first", "Mapping needs both your Plaid keys and your Actual budget.",
                h("a", { class: "btn btn--primary", href: status.plaidConfigured ? "#actual" : "#plaid" }, status.plaidConfigured ? "Go to Actual settings" : "Go to Plaid settings")));
    }

    // Loading Actual accounts downloads the budget, so it can take a few seconds.
    const [banks, actualAccounts, mappings] = await Promise.all([
        api("GET", "/api/banks"),
        api("GET", "/api/actual/accounts"),
        api("GET", "/api/mappings"),
    ]);
    const plaidAccounts = banks.banks.flatMap((b) => b.accounts.map((a) => ({ ...a, bank: b.bank })));

    if (!plaidAccounts.length) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("No bank accounts yet", "Link a bank first; its accounts will show up here.", h("a", { class: "btn btn--primary", href: "#banks" }, "Go to Banks")));
    }
    if (!actualAccounts.length) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("No open accounts in this Actual budget", "Create the accounts in Actual (on or off budget), then come back."));
    }

    const error = errorSlot();
    const selects = new Map();
    const rows = actualAccounts.map((acct) => {
        const select = h("select", { "aria-label": `Bank account for ${acct.name}` },
            h("option", { value: "" }, "Not imported"),
            banks.banks.map((b) => b.accounts.length > 0 && h("optgroup", { label: b.bank },
                b.accounts.map((a) => h("option", { value: a.id, selected: mappings[acct.id] === a.id }, `${a.name} ${mask(a.mask)}`)))));
        selects.set(acct.id, select);
        select.addEventListener("change", markDuplicates);
        return h("tr", {},
            h("td", {}, h("span", { class: "account__name" }, acct.name), acct.offbudget && h("span", { class: "muted" }, " · off budget")),
            h("td", {}, select));
    });

    function markDuplicates() {
        const counts = new Map();
        for (const s of selects.values()) if (s.value) counts.set(s.value, (counts.get(s.value) ?? 0) + 1);
        let dup = false;
        for (const s of selects.values()) {
            const isDup = s.value && counts.get(s.value) > 1;
            s.setAttribute("aria-invalid", isDup ? "true" : "false");
            s.style.borderColor = isDup ? "var(--danger)" : "";
            dup ||= isDup;
        }
        error.show(dup ? "Each bank account can import into only one Actual account." : "");
        return !dup;
    }

    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save mapping");
    const form = h("form", { style: "display:grid;gap:var(--s4)" },
        card(h("div", { class: "table-wrap" },
            h("table", {},
                h("thead", {}, h("tr", {}, h("th", {}, "Actual account"), h("th", {}, "Imports from"))),
                h("tbody", {}, rows)))),
        error.el,
        h("div", { class: "form__actions" }, save));
    // Wrap the table card without its own padding.
    form.firstChild.classList.add("card--flush");

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!markDuplicates()) return;
        // Keep mappings for Actual accounts that aren't listed (e.g. closed ones); saving replaces all mappings.
        const body = { ...mappings, ...Object.fromEntries([...selects].map(([id, s]) => [id, s.value || null])) };
        await busy(save, "Saving…", async () => {
            try {
                await api("PUT", "/api/mappings", body);
                toast("Mapping saved. New transactions import on the next run.");
                ctx.refreshShell();
            } catch (err) {
                error.show(err.message);
            }
        });
    });

    const unmapped = plaidAccounts.filter((a) => !Object.values(mappings).includes(a.id)).length;
    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Account mapping", "Choose which Actual account each bank account imports into. Bank accounts that aren't chosen are not imported."),
        status.env === "sandbox" && callout("warn", h("p", {}, "You're using Plaid Sandbox, so these are test transactions. Map them to test accounts, not your real ones.")),
        unmapped > 0 && h("p", { class: "muted" }, `${unmapped} bank account${unmapped === 1 ? " isn't" : "s aren't"} imported yet.`),
        form);
}
