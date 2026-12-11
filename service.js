import crypto from "node:crypto";
import { createPlaidClient, syncItemTransactions, describeError, plaidErrorCode } from "./plaid.js";
import { applyPlaidChanges, getBalance, ActualError } from "./actual.js";
import { linkLanguage, mappingsByItem, changesForAccount, plaidBalanceForActual, itemUsage, RELINK_ERROR_CODES } from "./helpers.js";

/** A problem with the request or the user's setup, shown to the user as-is. */
export class UserError extends Error {
    name = "UserError";
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

/** Plaid environments the service can use. Users always get Production; Sandbox is for tests only. */
const PLAID_ENVS = ["sandbox", "production"];
/** Days of history to request when a bank is linked: Plaid's maximum. Each account's start date trims it. */
const DAYS_REQUESTED = 730;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s) => typeof s === "string" && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const dayAfter = (s) => new Date(Date.parse(`${s}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const MAX_RUNS = 20;
export const MIN_SYNC_INTERVAL = 15;
export const DEFAULT_SYNC_INTERVAL = 360;

/** Fill in defaults for a user's record in the database (mutates and returns it). */
export function withDefaults(user = {}) {
    user.plaid = { clientId: "", secret: "", countryCodes: ["US"], itemLimit: 10, redirectUri: "", ...user.plaid };
    user.actual = { serverUrl: "", password: "", encryptionPassword: "", budgetId: "", budgetName: "", ...user.actual };
    user.sync = { intervalMinutes: DEFAULT_SYNC_INTERVAL, lastRunAt: null, ...user.sync };
    user.envs ??= {};
    user.runs ??= [];
    return user;
}

/** `obj[key]` only if it's the object's own entry, so ids like "__proto__" can't reach Object.prototype. */
const own = (obj, key) => (typeof key === "string" && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** A user's linked banks, accounts and mappings for one Plaid environment (mutates and returns it). */
function envState(user, env) {
    user.envs[env] = { items: {}, accounts: {}, mappings: {}, itemsCreated: [], ...user.envs[env] };
    return user.envs[env];
}

/**
 * A different Actual budget has different account ids, and none of the history imported so far.
 * Clear the mappings and restart every bank's sync from the beginning (mutates `user`).
 */
function resetForNewBudget(user) {
    for (const state of Object.values(user.envs)) {
        state.mappings = {};
        for (const item of Object.values(state.items ?? {})) resetItem(item);
    }
}

/**
 * Restart a bank's sync from the beginning. The reset counter lets an import that was already running notice the
 * reset and not save its (now stale) position over it, even when the position was empty before too.
 */
function resetItem(item) {
    item.cursor = null;
    item.resets = (item.resets ?? 0) + 1;
    // A full re-sync covers every account, so pending replays are no longer needed.
    delete item.skipped;
    delete item.replay;
}

export const isPlaidConfigured = (user) => Boolean(user.plaid.clientId && user.plaid.secret);
export const isActualConfigured = (user) => Boolean(user.actual.serverUrl && user.actual.password && user.actual.budgetId);

/** Ready for scheduled imports: both services configured and at least one account mapped. */
export function isReadyToSync(user, plaidEnv = "production") {
    return isPlaidConfigured(user) && isActualConfigured(user) && Object.keys(envState(user, plaidEnv).mappings).length > 0;
}

const isHttpUrl = (s) => {
    try {
        return ["http:", "https:"].includes(new URL(s).protocol);
    } catch {
        return false;
    }
};

/**
 * Everything a signed-in user can do. Each method takes the user's id first.
 *
 * @param {{
 *   db: Awaited<ReturnType<typeof import("./db.js").openDb>>,
 *   keys: ReturnType<typeof import("./secrets.js").createKeyring>,
 *   actual: ReturnType<typeof import("./actual.js").createActualRunner>,
 *   plaidFactory?: typeof createPlaidClient,
 *   clock?: () => Date,
 *   plaidEnv?: "production" | "sandbox",
 * }} deps
 */
export function createService({ db, keys, actual, plaidFactory = createPlaidClient, clock = () => new Date(), plaidEnv = "production" }) {
    // Always Production for users. Only tests pass "sandbox" (there is deliberately no setting or env var for it).
    if (!PLAID_ENVS.includes(plaidEnv)) throw new Error(`Unknown Plaid environment: ${plaidEnv}`);
    const running = new Set();

    const readUser = (userId) => withDefaults(structuredClone(db.read().data[userId]));
    const updateUser = (userId, fn) =>
        db.update((draft) => {
            draft.data[userId] = withDefaults(draft.data[userId]);
            return fn(draft.data[userId]);
        });

    /** The user's unlocked cipher. Stored secrets can only be read after the user has logged in since the last restart. */
    function keyFor(userId) {
        const cipher = keys.get(userId);
        if (!cipher) throw new UserError("Log in to unlock your saved credentials.", 423);
        return cipher;
    }

    function plaidFor(user, cipher) {
        if (!isPlaidConfigured(user)) throw new UserError("Set up your Plaid settings first.");
        return plaidFactory({ env: plaidEnv, clientId: user.plaid.clientId, secret: cipher.decrypt(user.plaid.secret) });
    }

    function actualCreds(user, cipher, { needBudget = true } = {}) {
        if (!user.actual.serverUrl || !user.actual.password) throw new UserError("Set up your Actual settings first.");
        if (needBudget && !user.actual.budgetId) throw new UserError("Choose an Actual budget first.");
        return {
            serverUrl: user.actual.serverUrl,
            password: cipher.decrypt(user.actual.password),
            encryptionPassword: cipher.decrypt(user.actual.encryptionPassword),
            budgetId: user.actual.budgetId,
        };
    }

    /** Turn Plaid/Actual failures into UserErrors with a readable message. */
    function external(e, env) {
        if (e instanceof UserError) return e;
        if (e instanceof ActualError) return new UserError(e.message, 502);
        if (plaidErrorCode(e)) return new UserError(describeError(e, env), 502);
        return e;
    }

    // --- Settings -------------------------------------------------------------------------------

    function getPlaidSettings(userId) {
        const { plaid } = readUser(userId);
        return {
            clientId: plaid.clientId,
            hasSecret: Boolean(plaid.secret),
            countryCodes: plaid.countryCodes,
            itemLimit: plaid.itemLimit,
            redirectUri: plaid.redirectUri,
        };
    }

    async function updatePlaidSettings(userId, input = {}) {
        const cipher = keyFor(userId);
        const clientId = String(input.clientId ?? "").trim();
        if (!clientId) throw new UserError("Client ID is required.");
        const countryCodes = (Array.isArray(input.countryCodes) ? input.countryCodes : String(input.countryCodes ?? "US").split(","))
            .map((c) => String(c).trim().toUpperCase())
            .filter(Boolean);
        if (!countryCodes.length || countryCodes.some((c) => !/^[A-Z]{2}$/.test(c))) {
            throw new UserError("Country codes must be two-letter codes, e.g. US, CA.");
        }
        const itemLimit = Number(input.itemLimit ?? 10);
        if (!Number.isInteger(itemLimit) || (itemLimit < 1 && itemLimit !== -1)) {
            throw new UserError("Connection limit must be a positive whole number, or -1 for unlimited.");
        }
        const redirectUri = String(input.redirectUri ?? "").trim();
        if (redirectUri && !redirectUri.startsWith("https://")) throw new UserError("Redirect URI must start with https://.");

        await updateUser(userId, (user) => {
            const secret = String(input.secret ?? "");
            if (!secret && !user.plaid.secret) throw new UserError("Secret is required.");
            user.plaid = {
                clientId,
                // Write-only: an empty field keeps the stored secret.
                secret: secret ? cipher.encrypt(secret) : user.plaid.secret,
                countryCodes,
                itemLimit,
                redirectUri,
            };
        });
        return getPlaidSettings(userId);
    }

    function getActualSettings(userId) {
        const { actual: a } = readUser(userId);
        return {
            serverUrl: a.serverUrl,
            hasPassword: Boolean(a.password),
            hasEncryptionPassword: Boolean(a.encryptionPassword),
            budgetId: a.budgetId,
            budgetName: a.budgetName,
        };
    }

    async function updateActualSettings(userId, input = {}) {
        const cipher = keyFor(userId);
        const serverUrl = String(input.serverUrl ?? "").trim().replace(/\/+$/, "");
        if (!isHttpUrl(serverUrl)) throw new UserError("Server URL must be an http:// or https:// address.");

        await updateUser(userId, (user) => {
            const password = String(input.password ?? "");
            if (!password && !user.actual.password) throw new UserError("Server password is required.");
            const encryptionPassword = String(input.encryptionPassword ?? "");
            const serverChanged = serverUrl !== user.actual.serverUrl;
            if (serverChanged && running.has(userId)) throw new UserError("An import is running. Change the server when it's finished.", 409);
            if (serverChanged && user.actual.budgetId) resetForNewBudget(user);
            user.actual = {
                serverUrl,
                // Write-only: an empty field keeps the stored value.
                password: password ? cipher.encrypt(password) : user.actual.password,
                encryptionPassword: input.clearEncryptionPassword
                    ? ""
                    : encryptionPassword ? cipher.encrypt(encryptionPassword) : user.actual.encryptionPassword,
                // A different server has different budgets.
                budgetId: serverChanged ? "" : String(input.budgetId ?? user.actual.budgetId),
                budgetName: serverChanged ? "" : String(input.budgetName ?? user.actual.budgetName),
            };
        });
        return getActualSettings(userId);
    }

    async function listBudgets(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        try {
            return await actual.listBudgets(userId, actualCreds(user, cipher, { needBudget: false }));
        } catch (e) {
            throw external(e);
        }
    }

    async function selectBudget(userId, budgetId) {
        if (running.has(userId)) throw new UserError("An import is running. Change the budget when it's finished.", 409);
        const budgets = await listBudgets(userId);
        const budget = budgets.find((b) => b.value === budgetId);
        if (!budget) throw new UserError("That budget isn't on your Actual server.");
        await updateUser(userId, (user) => {
            // Checked again here: an import may have started while the budgets were being listed.
            if (running.has(userId)) throw new UserError("An import is running. Change the budget when it's finished.", 409);
            if (user.actual.budgetId && user.actual.budgetId !== budget.value) resetForNewBudget(user);
            user.actual.budgetId = budget.value;
            user.actual.budgetName = budget.name;
        });
        return getActualSettings(userId);
    }

    function getSyncSettings(userId) {
        return { intervalMinutes: readUser(userId).sync.intervalMinutes };
    }

    async function updateSyncSettings(userId, input = {}) {
        const intervalMinutes = Number(input.intervalMinutes);
        if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_SYNC_INTERVAL) {
            throw new UserError(`Sync interval must be a whole number of minutes, at least ${MIN_SYNC_INTERVAL}.`);
        }
        await updateUser(userId, (user) => {
            user.sync.intervalMinutes = intervalMinutes;
        });
        return getSyncSettings(userId);
    }

    // --- Banks ----------------------------------------------------------------------------------

    function usageFor(user, state) {
        return plaidEnv === "production" ? itemUsage(state.itemsCreated.length, user.plaid.itemLimit) : null;
    }

    function listBanks(userId) {
        const user = readUser(userId);
        const state = envState(user, plaidEnv);
        const mappedTo = Object.fromEntries(Object.entries(state.mappings).map(([actualId, m]) => [m.plaidAccountId, actualId]));
        return {
            usage: usageFor(user, state),
            banks: Object.entries(state.items).map(([itemId, item]) => ({
                itemId,
                bank: item.bank,
                linkedAt: item.linkedAt,
                lastError: item.lastError,
                needsRelink: RELINK_ERROR_CODES.has(item.lastError?.code),
                accountsFetched: item.accountsFetched !== false,
                // Has this bank imported yet? Start dates only apply to the first import.
                imported: Boolean(item.cursor),
                accounts: Object.entries(state.accounts)
                    .filter(([, a]) => a.itemId === itemId)
                    .map(([id, a]) => ({ id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, mappedTo: mappedTo[id] ?? null })),
            })),
        };
    }

    /**
     * A Plaid Link token. "new" links another bank (a new Item); "update" re-authenticates an existing one
     * without using another connection.
     */
    async function linkToken(userId, { mode = "new", itemId, languages } = {}) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const state = envState(user, plaidEnv);
        const request = {
            user: { client_user_id: userId },
            client_name: "plaid2actual",
            country_codes: user.plaid.countryCodes,
            language: linkLanguage(languages),
            ...(user.plaid.redirectUri ? { redirect_uri: user.plaid.redirectUri } : {}),
        };
        if (mode === "update") {
            const item = own(state.items, itemId);
            if (!item) throw new UserError("That bank isn't linked.", 404);
            request.access_token = cipher.decrypt(item.token);
        } else if (mode === "new") {
            request.products = ["transactions"];
            request.transactions = { days_requested: DAYS_REQUESTED };
        } else {
            throw new UserError('Mode must be "new" or "update".');
        }
        try {
            const { link_token } = await plaid.link.createToken(request);
            return { linkToken: link_token };
        } catch (e) {
            throw external(e, plaidEnv);
        }
    }

    /**
     * Fetch a linked bank's accounts (and its name) from Plaid and store them. Accounts that disappeared are
     * removed along with their mappings.
     */
    async function refreshItemAccounts(userId, itemId, { clearError = false } = {}) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const env = plaidEnv;
        const stored = own(envState(user, env).items, itemId);
        if (!stored) throw new UserError("That bank isn't linked.", 404);

        let accounts;
        let item;
        try {
            ({ accounts, item } = await plaid.accounts.get({ access_token: cipher.decrypt(stored.token) }));
        } catch (e) {
            throw external(e, env);
        }
        let bank = item.institution_name || stored.bank;
        if (!item.institution_name && item.institution_id) {
            try {
                const { institution } = await plaid.institutions.getById({ institution_id: item.institution_id, country_codes: user.plaid.countryCodes });
                bank = institution.name;
            } catch {
                // The name is cosmetic; keep what we have.
            }
        }

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            const it = own(s.items, itemId);
            if (!it) return;
            it.bank = bank;
            it.institutionId = item.institution_id ?? it.institutionId;
            it.accountsFetched = true;
            if (clearError) it.lastError = null;
            const current = new Set(accounts.map((a) => a.account_id));
            for (const [accountId, a] of Object.entries(s.accounts)) {
                if (a.itemId !== itemId || current.has(accountId)) continue;
                delete s.accounts[accountId];
                for (const [actualId, m] of Object.entries(s.mappings)) if (m.plaidAccountId === accountId) delete s.mappings[actualId];
            }
            for (const a of accounts) {
                s.accounts[a.account_id] = { itemId, name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? null };
            }
        });
        return { bank, accounts: accounts.length };
    }

    /** Finish linking a new bank. Refuses accounts that are already linked, so a duplicate doesn't use a connection. */
    async function exchangePublicToken(userId, { publicToken, institutionId, institutionName, accountMasks = [] } = {}) {
        const cipher = keyFor(userId);
        if (!publicToken || typeof publicToken !== "string") throw new UserError("publicToken is required.");
        if (!Array.isArray(accountMasks) || accountMasks.some((m) => m != null && typeof m !== "string")) {
            throw new UserError("accountMasks must be a list of account masks.");
        }
        const masks = new Set(accountMasks.filter(Boolean));
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        // Accounts without a mask can't be told apart, so they never count as duplicates.
        const duplicate = Object.values(state.accounts).find(
            (a) => a.mask && masks.has(a.mask) && state.items[a.itemId]?.institutionId === institutionId
        );
        if (institutionId && duplicate) {
            return { linked: false, duplicate: true, bank: state.items[duplicate.itemId].bank };
        }

        let exchanged;
        try {
            exchanged = await plaid.item.exchangePublicToken({ public_token: publicToken });
        } catch (e) {
            throw external(e, env);
        }
        const { access_token, item_id } = exchanged;
        // Save the Item and count it in one write, right away: it uses a connection from this moment on, and
        // keeping its access token means it can still be fixed or removed if anything below fails.
        await updateUser(userId, (u) => {
            const s = envState(u, env);
            if (!s.itemsCreated.includes(item_id)) s.itemsCreated.push(item_id);
            s.items[item_id] = {
                token: cipher.encrypt(access_token),
                bank: (typeof institutionName === "string" && institutionName.trim()) || "Bank",
                institutionId: typeof institutionId === "string" ? institutionId : null,
                cursor: null,
                lastError: null,
                accountsFetched: false,
                linkedAt: clock().toISOString(),
            };
        });

        try {
            const { bank, accounts } = await refreshItemAccounts(userId, item_id);
            return { linked: true, itemId: item_id, bank, accounts };
        } catch (e) {
            const message = e instanceof UserError ? e.message : describeError(e, env);
            await updateUser(userId, (u) => {
                const it = envState(u, env).items[item_id];
                if (it) it.lastError = { code: plaidErrorCode(e) ?? null, message, at: clock().toISOString() };
            });
            return { linked: true, itemId: item_id, bank: null, accounts: 0, warning: `The bank was linked, but its accounts couldn't be loaded yet (${message}). Try "Refresh accounts".` };
        }
    }

    /**
     * Called after Link update mode succeeds: the bank may now share different accounts. The bank's error is
     * cleared only once Plaid confirms it works by returning its accounts.
     */
    /**
     * Start a bank's sync over: the next import fetches its history again, from each mapped account's start date.
     * Keeps the bank, its accounts and mappings, and uses no Plaid connection. Transactions still in Actual are
     * matched by their Plaid id, so only missing ones (e.g. deleted in Actual) come back.
     */
    async function resetItemSync(userId, itemId) {
        if (running.has(userId)) throw new UserError("An import is running. Try again when it's finished.", 409);
        await updateUser(userId, (user) => {
            if (running.has(userId)) throw new UserError("An import is running. Try again when it's finished.", 409);
            const item = own(envState(user, plaidEnv).items, itemId);
            if (!item) throw new UserError("That bank isn't linked.", 404);
            resetItem(item);
        });
        return { reset: true };
    }

    function markRelinked(userId, itemId) {
        return refreshItemAccounts(userId, itemId, { clearError: true });
    }

    /**
     * Remove a bank from Plaid and stop syncing it. This does NOT free up a connection on the plan, so the
     * caller must confirm that explicitly.
     */
    async function unlinkItem(userId, itemId, { confirmNoRefund } = {}) {
        const cipher = keyFor(userId);
        if (confirmNoRefund !== true) {
            throw new UserError("Unlinking doesn't free up a connection. Confirm with confirmNoRefund: true to unlink anyway.");
        }
        const user = readUser(userId);
        const env = plaidEnv;
        const item = own(envState(user, env).items, itemId);
        if (!item) throw new UserError("That bank isn't linked.", 404);

        let warning = null;
        try {
            await plaidFor(user, cipher).item.remove({ access_token: cipher.decrypt(item.token) });
        } catch (e) {
            // Already removed or invalid on Plaid's side: still clean up here.
            warning = `Plaid could not remove it (${describeError(e, env)}); it was removed here anyway.`;
        }

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            for (const [accountId, a] of Object.entries(s.accounts)) {
                if (a.itemId !== itemId) continue;
                delete s.accounts[accountId];
                for (const [actualId, m] of Object.entries(s.mappings)) {
                    if (m.plaidAccountId === accountId) delete s.mappings[actualId];
                }
            }
            delete s.items[itemId];
            // itemsCreated is deliberately kept: the Item still counts against the plan's limit.
        });
        return { unlinked: true, warning };
    }

    // --- Accounts & mappings ----------------------------------------------------------------------

    async function listActualAccounts(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        try {
            return await actual.withBudget(userId, actualCreds(user, cipher), async (api) => {
                // Closed accounts are included (marked), so mappings to them can be seen and removed.
                const accounts = await api.getAccounts();
                const result = [];
                for (const a of accounts) {
                    // The account's newest transaction: importing should start the day after it, to avoid duplicates.
                    const { data } = await api.aqlQuery(
                        api.q("transactions").filter({ account: a.id }).select(["date"]).orderBy({ date: "desc" }).limit(1)
                    );
                    const lastTransactionDate = data[0]?.date ?? null;
                    result.push({
                        id: a.id,
                        name: a.name,
                        offbudget: Boolean(a.offbudget),
                        closed: Boolean(a.closed),
                        lastTransactionDate,
                        suggestedStartDate: lastTransactionDate ? dayAfter(lastTransactionDate) : null,
                    });
                }
                return result;
            });
        } catch (e) {
            throw external(e);
        }
    }

    /** `{ [actualAccountId]: { plaidAccountId, startDate } }`. startDate (yyyy-MM-dd or null) limits the account's first import. */
    function getMappings(userId) {
        const user = readUser(userId);
        return Object.fromEntries(
            Object.entries(envState(user, plaidEnv).mappings).map(([actualId, m]) => [actualId, { plaidAccountId: m.plaidAccountId, startDate: m.startDate ?? null }])
        );
    }

    /**
     * Replace all mappings: `{ [actualAccountId]: { plaidAccountId, startDate } | plaidAccountId | null }`.
     * Each Plaid account maps to one Actual account at most. startDate is optional: transactions dated before it
     * are skipped on that account's first import (later imports aren't limited).
     */
    async function setMappings(userId, mappings = {}) {
        if (typeof mappings !== "object" || Array.isArray(mappings) || mappings === null) {
            throw new UserError("Mappings must be an object of Actual account id → bank account.");
        }
        await updateUser(userId, (user) => {
            const state = envState(user, plaidEnv);
            const next = {};
            const used = new Set();
            for (const [actualId, value] of Object.entries(mappings)) {
                if (!value) continue;
                if (!/^[\w-]{1,100}$/.test(actualId) || actualId === "__proto__") throw new UserError("Unknown Actual account in mappings.");
                const { plaidAccountId, startDate = null } = typeof value === "string" ? { plaidAccountId: value } : value;
                if (!plaidAccountId) continue;
                if (!own(state.accounts, plaidAccountId)) throw new UserError("Unknown Plaid account in mappings.");
                if (used.has(plaidAccountId)) throw new UserError("Each bank account can only be mapped to one Actual account.");
                if (startDate !== null && startDate !== "" && !isDate(startDate)) throw new UserError("Start dates must be real dates (yyyy-MM-dd).");
                used.add(plaidAccountId);
                next[actualId] = { plaidAccountId, startDate: startDate || null };
            }
            // Bank accounts that were skipped (their Actual account was closed or deleted): mapped again, their history
            // is replayed into the new account on the next import; set to Not imported, they're forgotten.
            const mappedPlaid = new Set(Object.values(next).map((m) => m.plaidAccountId));
            const previous = new Map(Object.entries(state.mappings).map(([actualId, m]) => [m.plaidAccountId, actualId]));
            for (const item of Object.values(state.items)) {
                for (const plaidAccountId of Object.keys(item.skipped ?? {})) {
                    if (!mappedPlaid.has(plaidAccountId)) {
                        delete item.skipped[plaidAccountId];
                    } else if (Object.entries(next).some(([actualId, m]) => m.plaidAccountId === plaidAccountId && actualId !== previous.get(plaidAccountId))) {
                        delete item.skipped[plaidAccountId];
                        item.replay = { ...item.replay, [plaidAccountId]: true };
                    }
                }
                for (const plaidAccountId of Object.keys(item.replay ?? {})) {
                    if (!mappedPlaid.has(plaidAccountId)) delete item.replay[plaidAccountId];
                }
            }
            state.mappings = next;
        });
        return getMappings(userId);
    }

    // --- Import & balances ------------------------------------------------------------------------

    /**
     * Import transactions for the user's mapped accounts.
     * Cursors only advance (and errors only clear) once Actual has synced, so a failed run is retried from the same point.
     *
     * @param {{actualAccountId?: string, trigger?: "manual" | "schedule"}} opts
     */
    async function importNow(userId, { actualAccountId, trigger = "manual" } = {}) {
        if (running.has(userId)) throw new UserError("An import is already running.", 409);
        running.add(userId);
        try {
            return await runImport(userId, { actualAccountId, trigger });
        } catch (e) {
            // Setup problems (UserError) are reported to the caller. Anything else (e.g. stored secrets that can't
            // be decrypted) is recorded as a failed run so it shows up in the app and the schedule moves on.
            if (!(e instanceof UserError)) {
                const at = clock().toISOString();
                const run = { id: crypto.randomUUID(), at, trigger, ok: false, accounts: [], errors: [e.message], notes: [] };
                await updateUser(userId, (u) => {
                    u.runs = [run, ...u.runs].slice(0, MAX_RUNS);
                    u.sync.lastRunAt = at;
                }).catch(() => {});
            }
            throw e;
        } finally {
            running.delete(userId);
        }
    }

    async function runImport(userId, { actualAccountId, trigger }) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const creds = actualCreds(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        let groups = [...mappingsByItem(state)];
        if (!groups.length) throw new UserError("Map at least one account first.");
        if (actualAccountId) {
            // Advancing an Item's cursor consumes updates for all its accounts, so siblings are imported together.
            groups = groups.filter(([, maps]) => maps.some((m) => m.actualId === actualAccountId));
            if (!groups.length) throw new UserError("That Actual account isn't mapped.", 404);
        }

        const run = { id: crypto.randomUUID(), at: clock().toISOString(), trigger, ok: true, accounts: [], errors: [], notes: [] };
        const itemResults = new Map(); // itemId → {updates, replay?} | {error}
        const mappedIds = (maps) => new Set(maps.map((m) => m.plaidAccountId));

        for (const [itemId, maps] of groups) {
            const item = state.items[itemId];
            try {
                const updates = await syncItemTransactions(cipher.decrypt(item.token), item.cursor, plaid);
                if (!item.cursor && !updates.added.length && updates.status === "NOT_READY") {
                    run.notes.push(`${item.bank}: Plaid is still fetching history. Try again in a few minutes.`);
                    continue;
                }
                // Bank accounts waiting for a replay (skipped while their Actual account was closed or deleted, now
                // mapped to an open one): fetch the bank's history once more, to apply to those accounts only.
                let replay = null;
                const pending = Object.keys(item.replay ?? {}).filter((id) => mappedIds(maps).has(id));
                if (pending.length) {
                    try {
                        replay = { accounts: new Set(pending), updates: await syncItemTransactions(cipher.decrypt(item.token), undefined, plaid) };
                    } catch (e) {
                        run.errors.push(`${item.bank}: couldn't fetch history to catch up skipped accounts: ${describeError(e, env)}`);
                    }
                }
                itemResults.set(itemId, { updates, replay });
            } catch (e) {
                const code = plaidErrorCode(e) ?? null;
                itemResults.set(itemId, { error: { code, message: describeError(e, env), at: run.at } });
                run.errors.push(`${item.bank}: ${describeError(e, env)}`);
            }
        }

        // Each account only takes new transactions dated on or after its start date, on every import: Plaid can
        // deliver a new bank's older history over several syncs, and history already in Actual must not come back.
        const sinceFor = (actualId) => state.mappings[actualId]?.startDate || undefined;
        // The reset count each bank started from. If it changed meanwhile (Re-import history, a budget switch),
        // this run's sync position is stale and must not overwrite the reset.
        const startResets = Object.fromEntries(groups.map(([itemId]) => [itemId, state.items[itemId].resets ?? 0]));

        const okItems = new Set();
        // Per bank: accounts skipped this run, accounts to replay next run, accounts whose replay finished.
        const bookkeeping = new Map(groups.map(([itemId]) => [itemId, { skipped: new Set(), scheduled: new Set(), replayed: new Set() }]));
        const toApply = groups.filter(([itemId]) => itemResults.get(itemId)?.updates);
        const record = (name, actualId, result) => {
            run.accounts.push({ actualAccountId: actualId, name, added: result.added, updated: result.updated, removed: result.removed, skipped: result.skippedBeforeSince, skippedReconciled: result.skippedReconciled });
            for (const err of result.errors) run.errors.push(`${name}: ${err.message}`);
        };
        if (toApply.length) {
            try {
                await actual.withBudget(userId, creds, async (api) => {
                    const actualAccounts = new Map((await api.getAccounts()).map((a) => [a.id, a]));
                    for (const [itemId, maps] of toApply) {
                        const { updates, replay } = itemResults.get(itemId);
                        const item = state.items[itemId];
                        const book = bookkeeping.get(itemId);
                        let itemOk = true;
                        for (const { actualId, plaidAccountId } of maps) {
                            const target = actualAccounts.get(actualId);
                            const bankAccount = state.accounts[plaidAccountId]?.name ?? "A bank account";
                            // Never import into an Actual account that was deleted or closed. The bank still moves on
                            // (its other accounts must not be re-processed); this account is caught up later.
                            if (!target || target.closed) {
                                book.skipped.add(plaidAccountId);
                                run.notes.push(`Skipped ${bankAccount}: its Actual account ${target ? `"${target.name}" is closed` : "was deleted"}. Change it on Account mapping (or reopen the account), and its transactions will be caught up.`);
                                continue;
                            }
                            // Skipped earlier, and its account is open again: catch it up on the next import.
                            if (item.skipped?.[plaidAccountId] && !replay?.accounts.has(plaidAccountId)) book.scheduled.add(plaidAccountId);
                            const name = target.name;
                            try {
                                const result = await applyPlaidChanges(api, actualId, item.bank, changesForAccount(updates, plaidAccountId), { since: sinceFor(actualId) });
                                record(name, actualId, result);
                                // Don't advance past transactions Actual rejected; re-importing is safe (deduped by id).
                                if (result.errors.length) itemOk = false;
                                if (replay?.accounts.has(plaidAccountId)) {
                                    // Catch-up: the bank's history, applied to this account only.
                                    const caught = await applyPlaidChanges(api, actualId, item.bank, changesForAccount(replay.updates, plaidAccountId), { since: sinceFor(actualId) });
                                    record(name, actualId, caught);
                                    if (!caught.errors.length) book.replayed.add(plaidAccountId);
                                }
                            } catch (e) {
                                itemOk = false;
                                run.errors.push(`${name}: ${describeError(e, env)}`);
                            }
                        }
                        if (itemOk) okItems.add(itemId);
                    }
                });
            } catch (e) {
                okItems.clear();
                for (const book of bookkeeping.values()) book.replayed.clear();
                run.errors.push(external(e).message);
            }
        }
        run.ok = run.errors.length === 0;

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            for (const [itemId, result] of itemResults) {
                const item = own(s.items, itemId);
                if (!item) continue; // unlinked meanwhile
                if ((item.resets ?? 0) !== startResets[itemId]) continue; // reset meanwhile: keep the reset
                if (result.error) {
                    item.lastError = result.error;
                    continue;
                }
                if (okItems.has(itemId)) {
                    item.cursor = result.updates.nextCursor;
                    item.lastError = null;
                }
                const book = bookkeeping.get(itemId);
                const skipped = { ...item.skipped };
                const replay = { ...item.replay };
                for (const id of book.skipped) skipped[id] = true;
                for (const id of book.scheduled) {
                    delete skipped[id];
                    replay[id] = true;
                }
                for (const id of book.replayed) delete replay[id];
                item.skipped = skipped;
                item.replay = replay;
            }
            u.runs = [run, ...u.runs].slice(0, MAX_RUNS);
            u.sync.lastRunAt = run.at;
        });
        return run;
    }

    /** Compare Actual balances with the balances Plaid reports (free, cached /accounts/get, so they may lag). */
    async function checkBalances(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const creds = actualCreds(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        const plaidAccounts = new Map(); // itemId → accounts | Error
        for (const [itemId, maps] of mappingsByItem(state)) {
            if (!maps.length) continue;
            try {
                plaidAccounts.set(itemId, (await plaid.accounts.get({ access_token: cipher.decrypt(state.items[itemId].token) })).accounts);
            } catch (e) {
                plaidAccounts.set(itemId, new Error(describeError(e, env)));
            }
        }

        try {
            return await actual.withBudget(userId, creds, async (api) => {
                const names = Object.fromEntries((await api.getAccounts()).map((a) => [a.id, a.name]));
                const rows = [];
                for (const [actualId, { plaidAccountId }] of Object.entries(state.mappings)) {
                    const account = state.accounts[plaidAccountId];
                    if (!account) continue;
                    const row = { actualAccountId: actualId, name: names[actualId] ?? actualId, bank: state.items[account.itemId]?.bank, actual: null, plaid: null, diff: null, match: false, error: null };
                    const fetched = plaidAccounts.get(account.itemId);
                    try {
                        row.actual = await getBalance(api, actualId);
                        if (fetched instanceof Error) throw fetched;
                        row.plaid = plaidBalanceForActual(fetched?.find((a) => a.account_id === plaidAccountId));
                        if (row.plaid != null) {
                            row.diff = Math.round((row.actual - row.plaid) * 100) / 100;
                            row.match = Math.abs(row.diff) < 0.005;
                        }
                    } catch (e) {
                        row.error = e.message;
                    }
                    rows.push(row);
                }
                return rows;
            });
        } catch (e) {
            throw external(e);
        }
    }

    function listRuns(userId) {
        return readUser(userId).runs;
    }

    /** Summary for the overview page. */
    function status(userId) {
        const user = readUser(userId);
        const state = envState(user, plaidEnv);
        const lastRunAt = user.sync.lastRunAt;
        return {
            // Local test mode (Plaid Sandbox), so the UI can say so on every page.
            testMode: plaidEnv === "sandbox",
            plaidConfigured: isPlaidConfigured(user),
            actualConfigured: isActualConfigured(user),
            banks: Object.keys(state.items).length,
            mappings: Object.keys(state.mappings).length,
            usage: usageFor(user, state),
            needsRelink: Object.entries(state.items)
                .filter(([, i]) => RELINK_ERROR_CODES.has(i.lastError?.code))
                .map(([itemId, i]) => ({ itemId, bank: i.bank })),
            lastRun: user.runs[0] ?? null,
            nextRunAt: isReadyToSync(user, plaidEnv)
                ? new Date((lastRunAt ? Date.parse(lastRunAt) : clock().getTime()) + (lastRunAt ? user.sync.intervalMinutes * 60_000 : 0)).toISOString()
                : null,
            running: running.has(userId),
        };
    }

    return {
        getPlaidSettings,
        updatePlaidSettings,
        getActualSettings,
        updateActualSettings,
        listBudgets,
        selectBudget,
        getSyncSettings,
        updateSyncSettings,
        listBanks,
        linkToken,
        exchangePublicToken,
        markRelinked,
        refreshItemAccounts,
        resetItemSync,
        unlinkItem,
        listActualAccounts,
        getMappings,
        setMappings,
        importNow,
        checkBalances,
        listRuns,
        status,
        isRunning: (userId) => running.has(userId),
        isUnlocked: (userId) => keys.has(userId),
        isReadyToSync: (userId) => isReadyToSync(readUser(userId), plaidEnv),
    };
}
