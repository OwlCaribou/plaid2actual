/** Banks: link, relink, refresh and unlink bank logins (Plaid Items), and connection usage. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, section, card, chip, callout, emptyState, button, busy, toast, confirmDialog, link } from "../lib/ui.js";
import { date, mask, plural } from "../lib/format.js";
import { openPlaidLink } from "../lib/plaid-link.js";

/** Connections used vs. the plan's limit. */
export function usageMeter(usage) {
    const unlimited = usage.limit === -1;
    const pct = unlimited ? 0 : Math.min(100, Math.round((usage.used / usage.limit) * 100));
    return h("div", { class: `meter meter--${usage.level}` },
        h("div", { style: "display:flex;justify-content:space-between;gap:var(--s3);flex-wrap:wrap" },
            h("span", {}, h("strong", { class: "num" }, String(usage.used)), unlimited ? " connections used (no limit set)" : ` of ${usage.limit} connections used`),
            !unlimited && h("span", { class: "muted num" }, `${usage.remaining} left`)),
        !unlimited && h("div", { class: "meter__bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(usage.limit), "aria-valuenow": String(usage.used), "aria-label": "Connections used" },
            h("div", { class: "meter__fill", style: `width:${pct}%` })),
        usage.level === "low" && h("p", { class: "muted" }, "You're running low. Link each bank only once, and use Relink (not unlink and link again) when a bank asks you to log in."),
        usage.level === "full" && h("p", { style: "color:var(--danger)" }, "You've used every connection your limit allows. Linking another bank will fail unless your Plaid plan allows more; raise the limit in Plaid settings after upgrading."),
        h("p", { class: "muted", style: "font-size:0.85rem" }, "Unlinked banks still count. The Plaid Dashboard has the official number."));
}

function bankStatus(bank) {
    if (bank.needsRelink) return chip("warn", "Needs login");
    if (bank.lastError) return chip("danger", "Error");
    if (!bank.accountsFetched) return chip("warn", "Accounts not loaded");
    return chip("ok", "Connected");
}

export async function render(ctx) {
    const data = await api("GET", "/api/banks");
    const plaidReady = (await api("GET", "/api/status")).plaidConfigured;

    if (!plaidReady) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Banks", "The bank logins plaid2actual imports from."),
            emptyState("Add your Plaid keys first", "plaid2actual links banks through your own Plaid account.", h("a", { class: "btn btn--primary", href: "#plaid" }, "Go to Plaid settings")));
    }

    const linkBtn = button("Link a bank", null, { kind: "primary" });
    linkBtn.addEventListener("click", async () => {
        if (data.usage?.level === "full") {
            const ok = await confirmDialog({
                title: "No connections left",
                body: h("p", {}, "You've used all the connections your limit allows. Plaid will refuse new banks unless your plan allows more. Try anyway?"),
                confirmLabel: "Open Plaid Link",
            });
            if (!ok) return;
        }
        await busy(linkBtn, "Opening Plaid…", async () => {
            try {
                const result = await openPlaidLink({ mode: "new" });
                if (!result) return;
                const { publicToken, metadata } = result;
                const res = await api("POST", "/api/plaid/exchange", {
                    publicToken,
                    institutionId: metadata.institution?.institution_id ?? null,
                    institutionName: metadata.institution?.name ?? null,
                    accountMasks: (metadata.accounts ?? []).map((a) => a.mask ?? null),
                });
                if (res.duplicate) toast(`${res.bank} is already linked, so it was skipped. No connection was used.`, "info");
                else if (res.warning) toast(res.warning, "danger");
                else toast(`Linked ${res.bank} (${plural(res.accounts, "account")}).`);
                ctx.rerender();
            } catch (e) {
                toast(e.message, "danger");
            }
        });
    });

    const bankCards = data.banks.map((bank) => renderBank(bank, data.env, ctx));

    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Banks", "Each bank login you link through Plaid. A login can include several accounts.", linkBtn),
        data.env === "production"
            ? callout("info", h("p", {}, "Each new bank login permanently uses one of your Plaid plan's connections, even if you unlink it later. Log in to each bank only once."))
            : callout("warn", h("p", {}, h("strong", {}, "Sandbox: "), "these are Plaid's test banks. Log in with username ", h("code", {}, "user_good"), " and password ", h("code", {}, "pass_good"), ".")),
        data.usage && card(usageMeter(data.usage)),
        bankCards.length
            ? h("div", { style: "display:grid;gap:var(--s4)" }, bankCards)
            : emptyState("No banks yet", "Link your first bank to start importing its transactions.", null),
        bankCards.length > 0 && h("p", { class: "muted" }, "Next: ", link("#mapping", "choose which Actual account each bank account imports into"), "."));
}

function renderBank(bank, env, ctx) {
    const relinkBtn = button(bank.needsRelink ? "Log in again" : "Relink", null, { kind: bank.needsRelink ? "primary" : "secondary" });
    relinkBtn.title = "Log in to this bank again through Plaid. Uses the same connection.";
    relinkBtn.addEventListener("click", () =>
        busy(relinkBtn, "Opening Plaid…", async () => {
            try {
                const result = await openPlaidLink({ mode: "update", itemId: bank.itemId });
                if (!result) return;
                await api("POST", `/api/banks/${encodeURIComponent(bank.itemId)}/relinked`, {});
                toast(`${bank.bank} is connected again.`);
                ctx.rerender();
            } catch (e) {
                toast(e.message, "danger");
            }
        }));

    const refreshBtn = button("Refresh accounts", null);
    refreshBtn.title = "Load this bank's current list of accounts from Plaid.";
    refreshBtn.addEventListener("click", () =>
        busy(refreshBtn, "Refreshing…", async () => {
            try {
                const res = await api("POST", `/api/banks/${encodeURIComponent(bank.itemId)}/refresh`, {});
                toast(`${res.bank}: ${plural(res.accounts, "account")}.`);
                ctx.rerender();
            } catch (e) {
                toast(e.message, "danger");
            }
        }));

    const unlinkBtn = button("Unlink", null, { kind: "danger-outline" });
    unlinkBtn.addEventListener("click", async () => {
        const ok = await confirmDialog({
            title: `Unlink ${bank.bank}?`,
            body: [
                h("p", {}, "plaid2actual stops importing from this bank and removes it from your Plaid account. Its account mappings are removed. Transactions already in Actual stay there."),
                env === "production" && callout("warn", h("p", {}, h("strong", {}, "This does not free up a connection. "), "The bank keeps counting against your plan's limit, and linking it again later uses another connection.")),
                h("p", { class: "muted" }, "If the bank just needs you to log in again, use Relink instead."),
            ],
            acknowledge: "I understand this won't free up a connection, and I won't use this bank with plaid2actual again.",
            confirmLabel: "Unlink bank",
            danger: true,
        });
        if (!ok) return;
        try {
            const res = await api("DELETE", `/api/banks/${encodeURIComponent(bank.itemId)}`, { confirmNoRefund: true });
            toast(res.warning ?? `Unlinked ${bank.bank}.`, res.warning ? "info" : "ok");
            ctx.rerender();
        } catch (e) {
            toast(e.message, "danger");
        }
    });

    return card(h("article", { class: "bank", "aria-label": bank.bank },
        h("div", { class: "bank__head" },
            h("div", { class: "bank__title" },
                h("h2", {}, bank.bank),
                bankStatus(bank),
                h("span", { class: "bank__meta" }, `Linked ${date(bank.linkedAt)}`)),
            h("div", { class: "bank__actions" }, relinkBtn, refreshBtn, unlinkBtn)),
        bank.lastError && callout(bank.needsRelink ? "warn" : "danger",
            h("p", {}, bank.needsRelink ? "The bank needs you to log in again. Imports from it are paused until you do." : bank.lastError.message)),
        bank.accounts.length
            ? h("ul", { class: "accounts" }, bank.accounts.map((a) =>
                h("li", {},
                    h("span", {}, h("span", { class: "account__name" }, a.name), h("span", { class: "account__mask" }, mask(a.mask))),
                    h("span", { class: "muted" }, a.subtype || a.type, " · ", a.mappedTo ? "Importing" : link("#mapping", "Not mapped")))))
            : h("p", { class: "muted" }, "No accounts loaded. Try Refresh accounts.")));
}
