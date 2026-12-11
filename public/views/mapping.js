/** Account mapping: which bank account imports into which Actual account, and from which date. */
import { h, mount } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, emptyState, errorSlot, busy, toast } from "../lib/ui.js";
import { mask, date } from "../lib/format.js";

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
    const plaidAccounts = banks.banks.flatMap((b) => b.accounts.map((a) => ({ ...a, bank: b.bank, bankImported: b.imported })));
    const plaidById = new Map(plaidAccounts.map((a) => [a.id, a]));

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
    const rows = new Map(); // actual account id → { select, dateInput }

    const tableRows = actualAccounts.map((acct) => {
        const saved = mappings[acct.id] ?? null;
        const select = h("select", { "aria-label": `Bank account for ${acct.name}` },
            h("option", { value: "" }, "Not imported"),
            banks.banks.map((b) => b.accounts.length > 0 && h("optgroup", { label: b.bank },
                b.accounts.map((a) => h("option", { value: a.id, selected: saved?.plaidAccountId === a.id }, `${a.name} ${mask(a.mask)}`)))));
        const dateInput = h("input", { type: "date", "aria-label": `Import ${acct.name} from` });
        const startCell = h("td", {});
        rows.set(acct.id, { select, dateInput });

        const latest = acct.lastTransactionDate
            ? `Newest in Actual: ${date(`${acct.lastTransactionDate}T12:00:00`)}`
            : "No transactions in Actual yet";

        /** Show the start date that applies to the bank account currently selected. */
        function renderStart() {
            const chosen = plaidById.get(select.value);
            if (!chosen) {
                mount(startCell, h("span", { class: "muted" }, "—"));
                return;
            }
            if (chosen.bankImported) {
                // Start dates only apply to a bank's first import, which already happened.
                const same = saved?.plaidAccountId === chosen.id;
                mount(startCell, h("span", { class: "muted" }, same
                    ? (saved.startDate ? `Started from ${date(`${saved.startDate}T12:00:00`)}` : "Started with full history")
                    : "Only new transactions: this bank has already imported"));
                return;
            }
            const keep = saved?.plaidAccountId === chosen.id;
            dateInput.value = keep ? (saved.startDate ?? "") : (acct.suggestedStartDate ?? "");
            mount(startCell, dateInput, h("div", { class: "field__hint" }, latest, ". Empty imports all history."));
        }
        select.addEventListener("change", () => {
            renderStart();
            markDuplicates();
        });
        renderStart();

        return h("tr", {},
            h("td", {}, h("span", { class: "account__name" }, acct.name), acct.offbudget && h("span", { class: "muted" }, " · off budget")),
            h("td", {}, select),
            startCell);
    });

    function markDuplicates() {
        const counts = new Map();
        for (const { select } of rows.values()) if (select.value) counts.set(select.value, (counts.get(select.value) ?? 0) + 1);
        let dup = false;
        for (const { select } of rows.values()) {
            const isDup = select.value && counts.get(select.value) > 1;
            select.setAttribute("aria-invalid", isDup ? "true" : "false");
            select.style.borderColor = isDup ? "var(--danger)" : "";
            dup ||= isDup;
        }
        error.show(dup ? "Each bank account can import into only one Actual account." : "");
        return !dup;
    }

    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save mapping");
    const form = h("form", { style: "display:grid;gap:var(--s4)" },
        h("div", { class: "card card--flush" }, h("div", { class: "table-wrap" },
            h("table", {},
                h("thead", {}, h("tr", {}, h("th", {}, "Actual account"), h("th", {}, "Imports from"), h("th", {}, "Start date"))),
                h("tbody", {}, tableRows)))),
        error.el,
        h("div", { class: "form__actions" }, save));

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!markDuplicates()) return;
        const shown = Object.fromEntries([...rows].map(([id, { select, dateInput }]) => {
            if (!select.value) return [id, null];
            const chosen = plaidById.get(select.value);
            const saved = mappings[id];
            // A bank that already imported ignores start dates; keep whatever was saved.
            const startDate = chosen?.bankImported ? (saved?.plaidAccountId === select.value ? saved.startDate : null) : (dateInput.value || null);
            return [id, { plaidAccountId: select.value, startDate }];
        }));
        // Keep mappings for Actual accounts that aren't listed (e.g. closed ones); saving replaces all mappings.
        const body = { ...mappings, ...shown };
        await busy(save, "Saving…", async () => {
            try {
                await api("PUT", "/api/mappings", body);
                toast("Mapping saved. New transactions import on the next run.");
                ctx.refreshShell();
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });

    const mappedIds = new Set(Object.values(mappings).map((m) => m.plaidAccountId));
    const unmapped = plaidAccounts.filter((a) => !mappedIds.has(a.id)).length;
    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Account mapping", "Choose which Actual account each bank account imports into, and from which date. Bank accounts that aren't chosen are not imported."),
        h("p", { class: "muted", style: "max-width:70ch" },
            "The start date is suggested as the day after the account's newest transaction in Actual, so history you already have isn't imported twice. It only applies to the bank's first import."),
        unmapped > 0 && h("p", { class: "muted" }, `${unmapped} bank account${unmapped === 1 ? " isn't" : "s aren't"} imported yet.`),
        form);
}
