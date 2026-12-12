/** Overview: what's set up, what needs attention, the last and next import. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, section, card, chip, callout, button, busy, toast, link, Kind } from "../lib/ui.js";
import { relativeTime, dateTime, plural } from "../lib/format.js";
import { usageMeter } from "./banks.js";
import { runSummary } from "./sync.js";

export async function render(ctx) {
    const status = await api("GET", "/api/status");

    const steps = [
        { done: status.plaidConfigured, text: "Add your Plaid keys", href: "#plaid" },
        { done: status.actualConfigured, text: "Connect to your Actual server and choose a budget", href: "#actual" },
        { done: status.banks > 0, text: "Link a bank", href: "#banks" },
        { done: status.mappings > 0, text: "Choose which Actual account each bank account imports into", href: "#mapping" },
    ];
    const setupDone = steps.every((s) => s.done);

    const importBtn = button("Import now", null, { kind: "primary" });
    importBtn.disabled = !setupDone || status.running;
    importBtn.addEventListener("click", () =>
        busy(importBtn, "Importing…", async () => {
            try {
                const run = await api("POST", "/api/import", {});
                toast(run.ok ? "Import finished." : "Import finished with errors.", run.ok ? Kind.OK : Kind.DANGER);
            } catch (e) {
                toast(e.message, Kind.DANGER);
            }
            ctx.rerender();
        }));

    const attention = status.needsRelink.map(({ itemId, bank }) =>
        callout(Kind.WARN,
            h("p", {}, h("strong", {}, bank), " needs you to log in again. Imports from it are paused until you do."),
            h("a", { class: "btn btn--secondary", href: `#banks`, dataset: { item: itemId } }, "Go to Banks")));

    const last = status.lastRun;
    const lastCard = card(h("div", { class: "stat" },
        h("span", { class: "stat__label" }, "Last import"),
        last
            ? [h("span", { class: "stat__value" }, relativeTime(last.at)),
                h("span", { class: "stat__sub" }, chip(last.ok ? Kind.OK : Kind.DANGER, last.ok ? "Succeeded" : "Had errors"), " ", runSummary(last))]
            : [h("span", { class: "stat__value" }, "Never"), h("span", { class: "stat__sub" }, "No imports yet.")]));

    const nextCard = card(h("div", { class: "stat" },
        h("span", { class: "stat__label" }, "Next import"),
        status.running
            ? h("span", { class: "stat__value" }, "Running now")
            : status.nextRunAt
                ? [h("span", { class: "stat__value" }, relativeTime(status.nextRunAt)), h("span", { class: "stat__sub", title: dateTime(status.nextRunAt) }, "Scheduled. ", link("#sync", "Change how often"))]
                : [h("span", { class: "stat__value" }, "Not scheduled"), h("span", { class: "stat__sub" }, "Finish setting up to start importing.")]));

    const banksCard = card(h("div", { class: "stat" },
        h("span", { class: "stat__label" }, "Banks"),
        h("span", { class: "stat__value" }, plural(status.banks, "bank")),
        h("span", { class: "stat__sub" }, `${plural(status.mappings, "account")} importing into Actual`)));

    return h("div", { class: "page" , style: "display:grid;gap:var(--s6)" },
        pageHeader("Overview", "plaid2actual imports your bank transactions into Actual Budget on a schedule.", importBtn),
        attention.length ? h("div", { style: "display:grid;gap:var(--s3)" }, attention) : null,
        !setupDone && section("Finish setting up", "Do these in order. Imports start automatically once they're done.",
            card(h("ol", { class: "checklist" }, steps.map((s, i) =>
                h("li", { class: s.done ? "done" : "" },
                    h("span", { class: "checklist__mark", "aria-hidden": "true" }, s.done ? "✓" : String(i + 1)),
                    h("span", { class: "checklist__text" }, s.done ? s.text : link(s.href, s.text), s.done ? h("span", { class: "visually-hidden" }, " (done)") : null)))))),
        h("div", { class: "grid" }, lastCard, nextCard, banksCard),
        status.usage && section("Plaid connections", "Every bank login you link uses one connection, permanently.", card(usageMeter(status.usage))),
        last && !last.ok && section("Errors in the last import", null,
            callout(Kind.DANGER, h("ul", { class: "run-errors" }, last.errors.map((e) => h("li", {}, e))), link("#sync", "See import history"))));
}
