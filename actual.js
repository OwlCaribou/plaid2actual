import * as actual from "@actual-app/api";
import fs from "node:fs";
import inquirer from "inquirer";
import { getAppConfigFromEnv, actualDataDir, ConfigError } from "./config.js";

/**
 * Budgets on the Actual server as prompt choices ({name, value: sync id}), one per budget.
 * getBudgets() lists local copies and server files, so the same budget can appear twice.
 * @param {Array<{name: string, groupId?: string}>} budgets
 */
export function budgetChoices(budgets) {
    const byGroup = new Map();
    for (const b of budgets) {
        if (b.groupId && !byGroup.has(b.groupId)) byGroup.set(b.groupId, { name: b.name, value: b.groupId });
    }
    return [...byGroup.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Ask which budget on the Actual server to import into. */
async function pickBudget(actualInstance, config) {
    if (!process.stdin.isTTY) {
        throw new ConfigError("No Actual budget selected yet. Run `setup` first.");
    }
    const choices = budgetChoices(await actualInstance.getBudgets());
    if (!choices.length) {
        throw new ConfigError("No budgets found on the Actual server. Create one in Actual (and sync it) first.");
    }
    if (choices.length === 1) {
        console.log(`Using Actual budget "${choices[0].name}".`);
        return choices[0].value;
    }
    const { budgetId } = await inquirer.prompt({
        type: "select",
        name: "budgetId",
        message: `Which Actual budget should ${config.get("user").replace(/_(sandbox|production)$/, "")} import into?`,
        choices,
    });
    return budgetId;
}

/**
 * Connect to the Actual server and download the user's budget. The first time, asks which budget to use and remembers it.
 * @returns {Promise<typeof actual>}
 */
export async function initialize(config) {
    const appConfig = getAppConfigFromEnv();

    try {
        const dataDir = actualDataDir(config.get("user"));
        fs.mkdirSync(dataDir, { recursive: true });
        await actual.init({
            serverURL: appConfig.ACTUAL_SERVER_URL,
            password: appConfig.ACTUAL_SERVER_PASSWORD,
            dataDir,
            // Actual's API logs internal debug output by default; set DEBUG=1 to see it.
            verbose: Boolean(process.env.DEBUG),
        });
    } catch (e) {
        throw new Error(`Could not connect to the Actual server: ${e.message}`, { cause: e });
    }

    let id = config.get("budget_id");
    if (!id) {
        id = await pickBudget(actual, config);
        config.set("budget_id", id);
    }

    try {
        await actual.downloadBudget(
            id,
            appConfig.ACTUAL_SERVER_ENCRYPTION_PASSWORD ? { password: appConfig.ACTUAL_SERVER_ENCRYPTION_PASSWORD } : undefined
        );
    } catch (e) {
        throw new Error(`Actual Budget error: ${e.message}`, { cause: e });
    }

    return actual;
}

export function listAccounts(actualInstance) {
    return actualInstance.getAccounts();
}

/** Balance of an Actual account, in currency units (e.g. dollars). */
export async function getBalance(actualInstance, accountId) {
    return actualInstance.utils.integerToAmount(await actualInstance.getAccountBalance(accountId));
}

// ---------------------------------------------------------------------------
// Plaid → Actual transaction mapping
// ---------------------------------------------------------------------------

/** ABN AMRO packs payee/description into one SEPA string; pull out the useful parts. */
function parseAbnAmroDescription(description) {
    let notes = description;
    let payee = description;

    if (description.includes("TRTP")) {
        const parts = description.split("/");
        if (parts[2].includes("iDEAL") || parts[2].includes("SEPA OVERBOEKING")) {
            payee = parts[8].trim();
            notes = parts[10].trim();
        } else if (parts[2].includes("SEPA Incasso")) {
            payee = parts[6].trim();
            notes = parts[10].trim();
        }
    } else if (description.includes("SEPA iDEAL")) {
        const parts = description.split("Naam:");
        payee = parts[1].split("Omschrijving:")[0].trim();
        notes = parts[1].split("Omschrijving:")[1].split("Kenmerk:")[0].trim();
    } else if (description.includes("BEA")) {
        const parts = description.split(",");
        payee = parts[1].replace(" Apple Pay", "").replace("Betaalpas", "").replace("PAS544", "").trim();
    } else if (description.includes("SEPA Incasso")) {
        const parts = description.split("Naam:");
        payee = parts[1].includes("Machtiging:")
            ? parts[1].split("Machtiging:")[0].trim()
            : parts[1].split("Omschrijving:")[0].trim();
        notes = parts[1].split("Omschrijving:")[1].split("IBAN:")[0].trim();
    } else if (description.includes("SEPA Overboeking")) {
        const parts = description.split("Naam:");
        if (parts.length > 1) {
            if (parts[1].includes("Omschrijving:")) {
                payee = parts[1].split("Omschrijving:")[0].trim();
                notes = parts[1].includes("Kenmerk:")
                    ? parts[1].split("Omschrijving:")[1].split("Kenmerk:")[0].trim()
                    : parts[1].split("Omschrijving:")[1].trim();
            } else {
                payee = parts[1].trim();
                notes = "";
            }
        } else {
            payee = parts[0];
            notes = "";
        }
    }
    return { payee, notes };
}

/** Map a Plaid transaction to an Actual import entity. */
export function mapTransaction(accountId, bankName, t) {
    // Plaid: positive = money leaving the account. Actual: negative = outflow, in integer cents.
    const amount = actual.utils.amountToInteger(-t.amount);
    const base = {
        account: accountId,
        date: t.date,
        amount,
        imported_id: t.transaction_id,
        cleared: !t.pending,
    };

    if (bankName === "ABN AMRO") {
        const { payee, notes } = parseAbnAmroDescription(t.name || "");
        return { ...base, payee_name: payee, imported_payee: payee, notes };
    }

    const payee = t.merchant_name || t.name;
    return { ...base, payee_name: payee, imported_payee: t.name || payee };
}

/** Look up Actual transactions in `accountId` by imported_id. Returns Map<imported_id, row>. */
async function findByImportedIds(actualInstance, accountId, importedIds) {
    const ids = [...new Set(importedIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const { data } = await actualInstance.aqlQuery(
        actualInstance.q("transactions")
            .filter({ account: accountId, imported_id: { $oneof: ids } })
            .select(["id", "imported_id", "is_parent"])
    );
    return new Map(data.map((row) => [row.imported_id, row]));
}

/**
 * Apply one batch of /transactions/sync updates for a single Actual account.
 *
 * - added (posted, replacing a pending txn we already imported): re-key the existing Actual txn so the
 *   user's category/notes survive the pending → posted transition.
 * - added (new): imported via importTransactions (dedupes on imported_id, honours Actual rules).
 * - modified: amount/date/cleared updated in place.
 * - removed: deleted from Actual.
 *
 * @param {{added: any[], modified: any[], removed: {transaction_id: string}[]}} changes already filtered to this account
 * @param {{since?: string, dryRun?: boolean}} opts `since` (yyyy-MM-dd) skips *new* transactions dated before it
 */
export async function applyPlaidChanges(actualInstance, accountId, bankName, changes, opts = {}) {
    const { since, dryRun } = opts;
    const stats = { added: 0, updated: 0, removed: 0, skippedBeforeSince: 0 };

    const existing = await findByImportedIds(actualInstance, accountId, [
        ...changes.added.map((t) => t.pending_transaction_id),
        ...changes.modified.map((t) => t.transaction_id),
        ...changes.removed.map((t) => t.transaction_id),
    ]);

    const toImport = [];
    const updates = [];

    for (const t of changes.added) {
        const pendingRow = t.pending_transaction_id && existing.get(t.pending_transaction_id);
        if (pendingRow) {
            updates.push([pendingRow, t]);
            // The pending id is now gone from Actual, so a matching "removed" entry is a no-op.
            existing.delete(t.pending_transaction_id);
        } else if (since && t.date < since) {
            stats.skippedBeforeSince++;
        } else {
            toImport.push(mapTransaction(accountId, bankName, t));
        }
    }

    for (const t of changes.modified) {
        const row = existing.get(t.transaction_id);
        if (row) {
            updates.push([row, t]);
        } else if (!since || t.date >= since) {
            toImport.push(mapTransaction(accountId, bankName, t));
        }
    }

    const toRemove = changes.removed
        .map((t) => existing.get(t.transaction_id))
        .filter(Boolean);

    if (dryRun) {
        return { ...stats, added: toImport.length, updated: updates.length, removed: toRemove.length, errors: [] };
    }

    for (const [row, t] of updates) {
        const mapped = mapTransaction(accountId, bankName, t);
        const fields = { imported_id: mapped.imported_id, date: mapped.date, cleared: mapped.cleared };
        // Changing a split parent's amount would unbalance its children; leave those for the user.
        if (!row.is_parent) fields.amount = mapped.amount;
        await actualInstance.updateTransaction(row.id, fields);
        stats.updated++;
    }

    let errors = [];
    if (toImport.length) {
        const result = await actualInstance.importTransactions(accountId, toImport);
        errors = result.errors || [];
        stats.added = result.added?.length ?? 0;
        stats.updated += result.updated?.length ?? 0;
    }

    for (const row of toRemove) {
        await actualInstance.deleteTransaction(row.id);
        stats.removed++;
    }

    return { ...stats, errors };
}

export async function finalize(actualInstance) {
    await actualInstance.sync();
    await actualInstance.shutdown();
}
