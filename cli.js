import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import opn from "better-opn";
import inquirer from "inquirer";
import terminalLink from "terminal-link";
import { getAppConfigFromEnv, getConf, ConfigError, IN_DOCKER } from "./config.js";
import { getPlaidClient, syncItemTransactions, describeError, plaidErrorCode } from "./plaid.js";
import { initialize, applyPlaidChanges, listAccounts, finalize, getBalance } from "./actual.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Languages Plaid Link can be displayed in (see LinkTokenCreateRequest.language). */
const PLAID_LINK_LANGUAGES = new Set(["da", "nl", "en", "et", "fr", "de", "ht", "hi", "it", "lv", "lt", "nb", "pl", "pt", "ro", "es", "sv", "vi"]);

/** Days of history to request when a bank is first linked: Plaid's maximum. `import --since` trims it. */
const DAYS_REQUESTED = 730;

/** Plaid error codes that mean the user must log in to the bank again (fixed with `relink`). */
const RELINK_ERROR_CODES = new Set(["ITEM_LOGIN_REQUIRED", "PENDING_EXPIRATION", "PENDING_DISCONNECT"]);

/** @type {import("conf").default} */
let config;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Group mapped Actual accounts by Plaid Item (bank login). /transactions/sync works per Item.
 * @param {Record<string, any>} syncingData the `actualSync` config entry, keyed by Actual account id
 * @returns {Map<string, {token: string, bank: string, accounts: any[]}>}
 */
export function groupAccountsByItem(syncingData) {
    const items = new Map();
    for (const [actualId, account] of Object.entries(syncingData)) {
        const itemId = account.plaidItemId;
        if (!items.has(itemId)) items.set(itemId, { token: account.plaidToken, bank: account.plaidBankName, accounts: [] });
        items.get(itemId).accounts.push({ actualId, ...account });
    }
    return items;
}

/** The subset of a /transactions/sync result that belongs to one Plaid account. */
export function changesForAccount(updates, plaidAccountId) {
    const mine = (t) => t.account_id === plaidAccountId;
    return {
        added: updates.added.filter(mine),
        modified: updates.modified.filter(mine),
        removed: updates.removed.filter(mine),
    };
}

/**
 * Balance Plaid reports, in Actual's sign convention.
 * Plaid reports credit/loan balances as a positive amount owed; Actual shows them as negative.
 */
export function plaidBalanceForActual(plaidAccount) {
    const current = plaidAccount?.balances?.current;
    if (current == null) return null;
    return ["credit", "loan"].includes(plaidAccount.type) ? -current : current;
}

/**
 * Plaid Link language for a browser's language list (navigator.languages), e.g. "nl-NL" → "nl".
 * Falls back to English when none is supported.
 * @param {string[] | string | undefined} browserLanguages
 */
export function linkLanguage(browserLanguages) {
    const list = Array.isArray(browserLanguages) ? browserLanguages : [browserLanguages];
    for (const tag of list) {
        if (typeof tag !== "string") continue;
        let lang = tag.trim().toLowerCase().split(/[-_]/)[0];
        if (lang === "no" || lang === "nn") lang = "nb"; // Plaid only has Norwegian Bokmål
        if (PLAID_LINK_LANGUAGES.has(lang)) return lang;
    }
    return "en";
}

/**
 * Every production Item this app has ever created, across all stores (one per `--user`).
 * Plaid counts every access token ever created against the plan's Item limit, and /item/remove
 * doesn't give it back, so this never shrinks when a bank is unlinked.
 * @param {Array<{itemsCreated?: string[], plaidAccounts?: Record<string, {plaidItemId: string}>}>} stores
 * @returns {Set<string>}
 */
export function createdItemIds(stores) {
    const ids = new Set();
    for (const store of stores) {
        for (const id of store?.itemsCreated || []) ids.add(id);
        // Items linked before tracking existed.
        for (const a of Object.values(store?.plaidAccounts || {})) ids.add(a.plaidItemId);
    }
    return ids;
}

/**
 * Where usage stands against PLAID_ITEM_LIMIT (-1 = unlimited).
 * @returns {{used: number, limit: number, remaining: number, level: "ok" | "low" | "full"}}
 */
export function itemUsage(used, limit) {
    if (limit === -1) return { used, limit, remaining: Infinity, level: "ok" };
    const remaining = Math.max(limit - used, 0);
    // Warn once 80% of the connections are used (2 of 10 left on Trial).
    const level = remaining === 0 ? "full" : used >= Math.ceil(limit * 0.8) ? "low" : "ok";
    return { used, limit, remaining, level };
}

/** Bank logins (Items) linked for this user, from the `plaidAccounts` config entry. */
export function linkedItems(plaidAccounts) {
    const items = new Map();
    for (const a of Object.values(plaidAccounts || {})) {
        if (!items.has(a.plaidItemId)) items.set(a.plaidItemId, { token: a.plaidToken, bank: a.plaidBankName, names: [] });
        items.get(a.plaidItemId).names.push(`${a.account.name} (${a.account.mask})`);
    }
    return items;
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

/** Production Items created by this app, read from every user's production store. */
function productionItemUsage() {
    const appConfig = getAppConfigFromEnv();
    const dir = path.dirname(config.path);
    const stores = fs.readdirSync(dir)
        .filter((f) => f.endsWith("_production.json"))
        .map((f) => {
            try {
                return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
            } catch {
                return {};
            }
        });
    return itemUsage(createdItemIds(stores).size, appConfig.PLAID_ITEM_LIMIT);
}

/** One-line summary of connection usage, plus a warning when running low. Production only. */
function printItemUsage() {
    if (getAppConfigFromEnv().PLAID_ENV !== "production") return null;
    const usage = productionItemUsage();
    if (usage.limit === -1) {
        console.log(`Plaid connections created: ${usage.used} (PLAID_ITEM_LIMIT=-1, no limit).`);
    } else {
        console.log(`Plaid connections used: ${usage.used} of ${usage.limit} (unlinked connections still count).`);
        if (usage.level === "full") {
            console.log(
                `⚠ You've used all ${usage.limit} connections allowed by PLAID_ITEM_LIMIT. Linking another bank will fail unless your Plaid plan ` +
                "allows more (upgrade it in the Plaid Dashboard, then raise PLAID_ITEM_LIMIT, or set it to -1 for unlimited)."
            );
        } else if (usage.level === "low") {
            console.log(`⚠ Only ${usage.remaining} connection(s) left. Link each bank only once, and use \`relink\` (not unlink + setup) when a bank asks you to log in again.`);
        }
    }
    return usage;
}

const plaidAccountRow = ({ account, plaidBankName }) => ({
    "Bank": plaidBankName,
    "Account": account.name,
    "Type": `${account.subtype}/${account.type}`,
    "Account #": account.mask,
});

/** Plaid accounts that have been linked via Plaid Link but not mapped to an Actual account yet. */
function unmappedPlaidAccounts() {
    const plaidAccounts = { ...(config.get("plaidAccounts") || {}) };
    for (const { plaidAccount } of Object.values(config.get("actualSync") || {})) {
        delete plaidAccounts[plaidAccount.account_id];
    }
    return plaidAccounts;
}

function printSyncedAccounts() {
    printItemUsage();
    const actualData = config.get("actualSync");
    if (!actualData || !Object.keys(actualData).length) {
        console.log("No syncing data found. Run `actualplaid setup` first.");
        return;
    }

    console.log("The following accounts are linked to Actual:");
    console.table(
        Object.values(actualData).map((account) => ({
            "Actual Account": account.actualName,
            "Plaid Bank": account.plaidBankName,
            "Plaid Account": account.plaidAccount.name,
            "Plaid Type": `${account.plaidAccount.subtype}/${account.plaidAccount.type}`,
            "Plaid Account #": account.plaidAccount.mask,
        }))
    );

    const unmapped = Object.values(unmappedPlaidAccounts());
    if (unmapped.length) {
        console.log("The following Plaid accounts are linked to this app, but not to Actual:");
        console.table(unmapped.map(plaidAccountRow));
    }
}

function requireInteractive(command) {
    if (!process.stdin.isTTY) {
        throw new ConfigError(
            `\`${command}\` is interactive. With Docker, run it as: docker compose run --rm --service-ports plaid2actual ${command}`
        );
    }
}

// ---------------------------------------------------------------------------
// Plaid Link web server
// ---------------------------------------------------------------------------

/**
 * @param {{updateItem?: {token: string, bank: string}}} [opts] when set, Link runs in update mode to
 *   re-authenticate that existing Item instead of creating a new one.
 */
function buildServer({ updateItem } = {}) {
    const appConfig = getAppConfigFromEnv();
    const plaid = getPlaidClient();
    const fastify = Fastify({ logger: { level: "error" } });

    fastify.register(fastifyStatic, {
        root: path.join(__dirname, "public"),
        prefix: "/public/",
    });

    fastify.get("/", (req, reply) => reply.sendFile("index.html"));

    fastify.post("/create_link_token", async (req, reply) => {
        const request = {
            user: { client_user_id: config.get("user") },
            client_name: "Actual Budget Plaid Importer",
            country_codes: appConfig.PLAID_COUNTRY_CODES,
            language: linkLanguage(req.body?.languages),
            ...(appConfig.PLAID_REDIRECT_URI ? { redirect_uri: appConfig.PLAID_REDIRECT_URI } : {}),
        };
        if (updateItem) {
            // Update mode: same Item and access token, so it doesn't use another connection.
            request.access_token = updateItem.token;
        } else {
            request.products = ["transactions"];
            request.transactions = { days_requested: DAYS_REQUESTED };
        }
        try {
            const response = await plaid.link.createToken(request);
            return { link_token: response.link_token, mode: updateItem ? "update" : "new", bank: updateItem?.bank };
        } catch (e) {
            console.error("\nCould not create a Plaid Link token:", describeError(e));
            return reply.code(500).send({ error: describeError(e) });
        }
    });

    fastify.post("/relinked", async () => {
        console.log(`\nReconnected ${updateItem?.bank ?? "bank"}.`);
        return { ok: true };
    });

    fastify.post("/get_access_token", async (req, reply) => {
        const { public_token, institution_id, account_masks = [] } = req.body || {};
        if (!public_token) {
            return reply.code(400).send({ error: "public_token is required" });
        }

        // Every new access token permanently counts against the plan's Item limit, so don't create
        // a second Item for accounts that are already linked.
        const alreadyLinked = Object.values(config.get("plaidAccounts") || {}).filter(
            (a) => a.plaidInstitutionId === institution_id && account_masks.includes(a.account.mask)
        );
        if (institution_id && alreadyLinked.length) {
            const bank = alreadyLinked[0].plaidBankName;
            console.log(`\nSkipped ${bank}: those accounts are already linked. Use \`actualplaid relink\` if the bank needs you to log in again.`);
            return { ok: false, duplicate: true, bank };
        }

        try {
            const { access_token, item_id } = await plaid.item.exchangePublicToken({ public_token });
            // Record it right away: the Item counts against the plan limit from this moment on.
            config.set("itemsCreated", [...new Set([...(config.get("itemsCreated") || []), item_id])]);
            const { accounts, item } = await plaid.accounts.get({ access_token });

            let name = item.institution_name || item.institution_id;
            if (!item.institution_name && item.institution_id) {
                try {
                    const { institution } = await plaid.institutions.getById({
                        institution_id: item.institution_id,
                        country_codes: appConfig.PLAID_COUNTRY_CODES,
                    });
                    name = institution.name;
                } catch {
                    // Name is cosmetic; fall back to the id.
                }
            }

            for (const account of accounts) {
                config.set(`plaidAccounts.${account.account_id}`, {
                    account,
                    plaidToken: access_token,
                    plaidItemId: item_id,
                    plaidBankName: name,
                    plaidInstitutionId: item.institution_id,
                });
            }
            console.log(`\nLinked ${name}: ${accounts.map((a) => `${a.name} (${a.mask})`).join(", ")}`);
            if (appConfig.PLAID_ENV === "production") printItemUsage();
            return { ok: true, bank: name, accounts: accounts.length };
        } catch (e) {
            console.error("\nError linking account:", describeError(e));
            return reply.code(500).send({ error: describeError(e) });
        }
    });

    return fastify;
}

/** Serve the Plaid Link page until the user says they're done. */
async function runLinkServer(opts) {
    const appConfig = getAppConfigFromEnv();
    const server = buildServer(opts);
    try {
        await server.listen({ port: appConfig.APP_PORT, host: appConfig.APP_BIND_ADDRESS });
    } catch (e) {
        throw new Error(`Could not start the linking web server on ${appConfig.APP_BIND_ADDRESS}:${appConfig.APP_PORT}: ${e.message}`);
    }

    const url = `http://localhost:${appConfig.APP_PORT}`;
    if (IN_DOCKER) {
        console.log(
            `Open ${url} in a browser to link with Plaid (or the host port / HTTPS address you've published it at).\n` +
            "NOTE: Return to this terminal when you're done."
        );
    } else {
        console.log(`Opening ${url} to link with Plaid (if you reach this machine at another address, use that instead)...\nNOTE: Return to this terminal when you're done.`);
        opn(url);
    }

    try {
        let done = false;
        while (!done) {
            ({ done } = await inquirer.prompt({ type: "confirm", name: "done", message: "Are you done in Plaid Link?" }));
        }
    } finally {
        await server.close();
    }
}

async function startLinkingPlaid() {
    const appConfig = getAppConfigFromEnv();

    if (appConfig.PLAID_ENV === "production") {
        const usage = printItemUsage();
        const { proceed } = await inquirer.prompt({
            type: "confirm",
            name: "proceed",
            default: usage.level !== "full",
            message:
                "You are linking in PRODUCTION. Every new bank login (Item) permanently uses one of your plan's connections, " +
                `even if you unlink it later; log in to each bank only once. See the ${terminalLink("Plaid Dashboard", "https://dashboard.plaid.com/")} for usage. Proceed?`,
        });
        if (!proceed) {
            throw new Error("Plaid linking cancelled");
        }
    } else {
        console.log("Sandbox mode: use the test credentials user_good / pass_good when Plaid Link asks you to log in.");
    }

    await runLinkServer();

    const plaidAccounts = config.get("plaidAccounts");
    if (!plaidAccounts || !Object.keys(plaidAccounts).length) {
        throw new Error("You did not link any Plaid accounts");
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function setup() {
    requireInteractive("setup");
    let plaidAccounts = unmappedPlaidAccounts();

    if (!Object.keys(plaidAccounts).length) {
        console.log("There are no Plaid accounts waiting to be mapped to Actual. Link at least one bank to continue.");
        await startLinkingPlaid();
    } else {
        console.log("The following accounts are linked to Plaid, but not to Actual:");
        console.table(Object.values(plaidAccounts).map(plaidAccountRow));
        const { linkMore } = await inquirer.prompt({
            type: "confirm",
            name: "linkMore",
            message: "Do you want to link additional banks first?",
            default: false,
        });
        if (linkMore) {
            await startLinkingPlaid();
        }
    }
    plaidAccounts = unmappedPlaidAccounts();

    console.log("The following Plaid accounts are available to map to Actual:");
    console.table(Object.values(plaidAccounts).map(plaidAccountRow));

    const actual = await initialize(config);
    const alreadyMapped = new Set(Object.keys(config.get("actualSync") || {}));
    const actualAccounts = (await listAccounts(actual)).filter((a) => !a.closed && !alreadyMapped.has(a.id));

    if (!actualAccounts.length) {
        await actual.shutdown();
        throw new Error("No unmapped, open accounts found in Actual. Create the accounts in Actual first, then re-run setup.");
    }

    const { accountsToSync } = await inquirer.prompt({
        type: "checkbox",
        name: "accountsToSync",
        message: "Which Actual accounts do you want to sync with Plaid?",
        choices: actualAccounts.map(({ name, id }) => ({ name, value: id })),
    });

    for (const acctId of accountsToSync) {
        const actualAcct = actualAccounts.find((a) => a.id === acctId);
        const choices = Object.values(plaidAccounts).map(({ account, plaidBankName }) => ({
            value: account.account_id,
            name: `${plaidBankName}: ${account.name} - ${account.subtype}/${account.type} (${account.mask})`,
        }));
        if (!choices.length) {
            console.log(`No Plaid accounts left to map to "${actualAcct.name}".`);
            break;
        }
        const { plaidAccountId } = await inquirer.prompt({
            type: "select",
            name: "plaidAccountId",
            message: `Which Plaid account do you want to sync with "${actualAcct.name}"?`,
            choices,
        });
        const picked = plaidAccounts[plaidAccountId];
        delete plaidAccounts[plaidAccountId];

        config.set(`actualSync.${acctId}`, {
            actualName: actualAcct.name,
            actualAccountId: actualAcct.id,
            plaidItemId: picked.plaidItemId,
            plaidToken: picked.plaidToken,
            plaidAccount: picked.account,
            plaidBankName: picked.plaidBankName,
        });
    }

    await actual.shutdown();
    printSyncedAccounts();
    console.log("Setup completed successfully. Run `actualplaid import` to sync transactions into Actual.");
}

/**
 * @param {{account?: string, since?: string}} flags
 */
async function importTransactions(flags) {
    if (flags.since && !/^\d{4}-\d{2}-\d{2}$/.test(flags.since)) {
        throw new ConfigError(`--since must be formatted yyyy-MM-dd (got "${flags.since}")`);
    }
    const syncingData = config.get("actualSync") || {};
    if (!Object.keys(syncingData).length) {
        throw new ConfigError("No syncing data found. Run `actualplaid setup` first.");
    }

    let selected = [...groupAccountsByItem(syncingData).entries()];
    if (flags.account) {
        selected = selected.filter(([, item]) => item.accounts.some((a) => a.actualName === flags.account));
        if (!selected.length) {
            throw new ConfigError(`No synced Actual account named "${flags.account}". Run \`actualplaid ls\` to see them.`);
        }
        // Advancing an Item's cursor consumes updates for all its accounts, so they're imported together.
        const siblings = selected.flatMap(([, item]) => item.accounts.map((a) => a.actualName)).filter((n) => n !== flags.account);
        if (siblings.length) {
            console.log(`Note: also importing ${siblings.join(", ")}, which share a bank login with "${flags.account}".`);
        }
    }

    const actual = await initialize(config);
    const newCursors = {};
    let failures = 0;

    for (const [itemId, item] of selected) {
        const cursor = config.get(`plaidItems.${itemId}.cursor`);
        let updates;
        try {
            updates = await syncItemTransactions(item.token, cursor);
        } catch (e) {
            failures++;
            console.error(`✗ ${item.bank}: ${describeError(e)}`);
            if (RELINK_ERROR_CODES.has(plaidErrorCode(e))) {
                console.error(`  ${item.bank} needs you to log in again. Run \`actualplaid relink\` (this reuses the existing connection).`);
            }
            continue;
        }

        if (!cursor && !updates.added.length && updates.status === "NOT_READY") {
            console.log(`… ${item.bank}: Plaid is still fetching history for this bank. Try again in a few minutes.`);
            continue;
        }

        let itemOk = true;
        for (const account of item.accounts) {
            const changes = changesForAccount(updates, account.plaidAccount.account_id);
            try {
                const result = await applyPlaidChanges(actual, account.actualId, account.plaidBankName, changes, { since: flags.since });
                const skipped = result.skippedBeforeSince ? `, ${result.skippedBeforeSince} skipped (before ${flags.since})` : "";
                console.log(`✓ ${account.actualName}: ${result.added} added, ${result.updated} updated, ${result.removed} removed${skipped}`);
                for (const err of result.errors) console.error(`  ! ${err.message}`);
            } catch (e) {
                itemOk = false;
                failures++;
                console.error(`✗ ${account.actualName}: ${describeError(e)}`);
            }
        }
        if (itemOk) newCursors[itemId] = updates.nextCursor;
    }

    await finalize(actual);

    // Only advance cursors once Actual has synced, so a failed run is retried from the same point.
    for (const [itemId, nextCursor] of Object.entries(newCursors)) {
        config.set(`plaidItems.${itemId}.cursor`, nextCursor);
    }

    console.log(`${new Date().toISOString()} ${failures ? `Import finished with ${failures} error(s).` : "Import completed for all accounts."}`);
    if (failures) process.exitCode = 1;
}

async function check() {
    const syncingData = config.get("actualSync") || {};
    if (!Object.keys(syncingData).length) {
        console.log("No syncing data found. Run `actualplaid setup` first.");
        return;
    }

    const plaid = getPlaidClient();
    const actual = await initialize(config);
    const accountsByToken = new Map();
    const rows = [];

    for (const [actualId, account] of Object.entries(syncingData)) {
        try {
            // /accounts/get is free and returns cached balances (unlike the per-request /accounts/balance/get).
            if (!accountsByToken.has(account.plaidToken)) {
                accountsByToken.set(account.plaidToken, (await plaid.accounts.get({ access_token: account.plaidToken })).accounts);
            }
            const plaidAcct = accountsByToken.get(account.plaidToken).find((a) => a.account_id === account.plaidAccount.account_id);
            const plaidBalance = plaidBalanceForActual(plaidAcct);
            const actualBalance = await getBalance(actual, actualId);
            const match = plaidBalance != null && Math.abs(actualBalance - plaidBalance) < 0.005;
            rows.push({
                "Account": account.actualName,
                "Bank": account.plaidBankName,
                "Actual": actualBalance.toFixed(2),
                "Plaid": plaidBalance == null ? "n/a" : plaidBalance.toFixed(2),
                "Diff": plaidBalance == null ? "" : (actualBalance - plaidBalance).toFixed(2),
                "": match ? "✓" : "✗",
            });
        } catch (e) {
            rows.push({ "Account": account.actualName, "Bank": account.plaidBankName, "Actual": "", "Plaid": describeError(e), "Diff": "", "": "✗" });
        }
    }
    await actual.shutdown();

    console.table(rows);
    console.log("Note: Plaid balances are cached and may lag; differences can also come from a missing starting balance in Actual.");
    if (rows.some((r) => r[""] !== "✓")) process.exitCode = 1;
}

/** Re-authenticate an existing bank login with Plaid Link update mode (no new Item is created). */
async function relink() {
    requireInteractive("relink");
    const items = linkedItems(config.get("plaidAccounts"));
    if (!items.size) {
        console.log("No linked banks. Run `actualplaid setup` to link one.");
        return;
    }

    const { itemId } = await inquirer.prompt({
        type: "select",
        name: "itemId",
        message: "Which bank do you need to log in to again?",
        choices: [...items].map(([id, item]) => ({ value: id, name: `${item.bank}: ${item.names.join(", ")}` })),
    });
    const item = items.get(itemId);
    console.log(`Log in to ${item.bank} in Plaid Link. This repairs the existing connection; it does not use a new one.`);
    await runLinkServer({ updateItem: item });
}

async function unlink() {
    requireInteractive("unlink");
    const syncingData = config.get("actualSync") || {};
    const plaidAccounts = config.get("plaidAccounts") || {};
    const items = linkedItems(plaidAccounts);
    if (!items.size) {
        console.log("No linked banks.");
        return;
    }

    console.log(
        "Unlinking removes the bank from Plaid (/item/remove) and stops syncing it. On paid plans this ends the Transactions " +
        "subscription for it.\n\n" +
        "⚠ It does NOT free up a connection: the bank keeps counting against your plan's limit, and linking it again later " +
        "uses another one. Only unlink a bank you will never use with plaid2actual again.\n" +
        "If the bank just needs you to log in again, use `actualplaid relink` instead.\n"
    );
    const { understood } = await inquirer.prompt({
        type: "confirm",
        name: "understood",
        default: false,
        message: "Do you understand that unlinking will not free up a connection, and that you should only unlink a bank you will never use again?",
    });
    if (!understood) {
        console.log("Nothing was unlinked.");
        return;
    }

    const { itemIds } = await inquirer.prompt({
        type: "checkbox",
        name: "itemIds",
        message: "Which bank logins do you want to unlink?",
        choices: [...items].map(([id, item]) => ({ value: id, name: `${item.bank}: ${item.names.join(", ")}` })),
    });
    if (!itemIds.length) return;

    const plaid = getPlaidClient();
    for (const itemId of itemIds) {
        const item = items.get(itemId);
        // Keep counting it: a removed Item still counts against the plan's limit.
        config.set("itemsCreated", [...new Set([...(config.get("itemsCreated") || []), itemId])]);
        try {
            await plaid.item.remove({ access_token: item.token });
        } catch (e) {
            // Already removed/invalid on Plaid's side: still clean up locally.
            console.error(`Plaid could not remove ${item.bank} (${describeError(e)}); removing it locally anyway.`);
        }
        for (const [id, a] of Object.entries(plaidAccounts)) {
            if (a.plaidItemId === itemId) config.delete(`plaidAccounts.${id}`);
        }
        for (const [id, a] of Object.entries(syncingData)) {
            if (a.plaidItemId === itemId) config.delete(`actualSync.${id}`);
        }
        config.delete(`plaidItems.${itemId}`);
        console.log(`Unlinked ${item.bank}.`);
    }
}

/**
 * @param {string} command
 * @param {{user?: string, account?: string, since?: string}} flags
 */
export default async function run(command, flags) {
    if (!command) {
        console.log('Try "actualplaid --help"');
        return;
    }

    const commands = {
        config: async () => console.log(`Config for this app is located at: ${config.path}`),
        setup,
        import: () => importTransactions(flags),
        check,
        ls: async () => printSyncedAccounts(),
        relink,
        unlink,
    };
    if (!commands[command]) {
        throw new ConfigError(`Unknown command "${command}". Try "actualplaid --help".`);
    }

    config = getConf(flags.user || "default");
    await commands[command]();
}
