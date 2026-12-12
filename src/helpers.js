/** Pure helpers (no I/O), shared by the service layer and covered directly by tests. */

/** Languages Plaid Link can be displayed in (see LinkTokenCreateRequest.language). */
const PLAID_LINK_LANGUAGES = new Set(["da", "nl", "en", "et", "fr", "de", "ht", "hi", "it", "lv", "lt", "nb", "pl", "pt", "ro", "es", "sv", "vi"]);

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
 * Mapped Actual accounts grouped by Plaid Item (bank login). /transactions/sync works per Item.
 * @param {{accounts: Record<string, {itemId: string}>, mappings: Record<string, {plaidAccountId: string}>}} state
 * @returns {Map<string, Array<{actualId: string, plaidAccountId: string}>>}
 */
export function mappingsByItem(state) {
    const items = new Map();
    for (const [actualId, { plaidAccountId }] of Object.entries(state.mappings || {})) {
        const itemId = state.accounts?.[plaidAccountId]?.itemId;
        if (!itemId) continue; // the bank was unlinked
        if (!items.has(itemId)) items.set(itemId, []);
        items.get(itemId).push({ actualId, plaidAccountId });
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
 * Where usage stands against the plan's connection limit (-1 = unlimited).
 * Plaid counts every Item ever created, and /item/remove doesn't give it back, so `used` is the number of
 * Items ever created, not the number currently linked.
 * @returns {{used: number, limit: number, remaining: number | null, level: "ok" | "low" | "full"}}
 */
export function itemUsage(used, limit) {
    if (limit === -1) return { used, limit, remaining: null, level: "ok" };
    const remaining = Math.max(limit - used, 0);
    // Warn once 80% of the connections are used (2 of 10 left on Trial).
    const level = remaining === 0 ? "full" : used >= Math.ceil(limit * 0.8) ? "low" : "ok";
    return { used, limit, remaining, level };
}

/** Plaid error codes that mean the user must log in to the bank again (fixed with Link update mode). */
export const RELINK_ERROR_CODES = new Set(["ITEM_LOGIN_REQUIRED", "PENDING_EXPIRATION", "PENDING_DISCONNECT"]);

const accountKey = (s) => (typeof s === "string" && s.trim() ? s.trim().toLowerCase() : null);

/**
 * Why a new bank login was refused as a possible duplicate of one already linked (see findDuplicateItem).
 * These cross from helpers.js to service.js (and the API), so name them once.
 */
export const DuplicateReason = Object.freeze({
    SAME_ACCOUNT: "same-account",
    ACCOUNTS_UNKNOWN: "accounts-unknown",
    NO_ACCOUNTS: "no-accounts",
    UNVERIFIABLE: "unverifiable",
});

// Compares by UTF-16 code unit, so the order is the same everywhere (unlike localeCompare).
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Whether a bank login that Plaid Link just finished is already linked. Checked before its public token is
 * exchanged, because exchanging is what uses a connection (for good). Following Plaid's guidance, logins at the
 * same institution are compared by their accounts' masks and names. Whenever it can't be ruled out, it counts as
 * already linked: a wrongly refused link costs a retry, a wrongly allowed one costs a connection forever.
 *
 * @param state the user's state for the Plaid environment ({items, accounts})
 * @param {string} institutionId from Link's metadata
 * @param {{name?: string|null, mask?: string|null}[]} incoming the accounts from Link's metadata
 * @returns {null | {itemId: string, reason: "same-account" | "accounts-unknown" | "no-accounts" | "unverifiable", account?: string | null, previously?: boolean, alsoUnloaded?: boolean}}
 *   `account` names the matching account, and `previously` says the login no longer shares it (Relink dropped it).
 */
export function findDuplicateItem(state, institutionId, incoming) {
    // Sorted by id, so the result never depends on the order logins happen to be stored in. (Which login gets named
    // is arbitrary but stable; nothing relies on it being the oldest.)
    const sameBank = Object.entries(state.items).filter(([, item]) => item.institutionId === institutionId).sort(([a], [b]) => byCode(a, b));
    if (!sameBank.length) return null;
    const key = (a) => ({ mask: accountKey(a.mask), name: accountKey(a.name) });
    const linking = incoming.map(key);
    // Two accounts are the same if their masks match; if either has no mask, if their names match.
    const same = (a, b) => (a.mask && b.mask ? a.mask === b.mask : Boolean(a.name && b.name && a.name === b.name));
    const matches = (known) => linking.some((a) => same(a, key(known)));
    const label = (a) => (typeof a.name === "string" && a.name.trim()) || (typeof a.mask === "string" && a.mask.trim()) || null;
    const blank = (a) => { const k = key(a); return !k.mask && !k.name; };

    // Look at every login at this bank before choosing the reason, so the most useful one is given: a match with
    // an account a login shares now beats everything; then a match with one it shared before (noting any login whose
    // accounts haven't loaded, which could still be the duplicate); then "accounts haven't loaded", "shares none"
    // and "can't tell".
    let previous = null;
    const unloaded = []; // every login whose accounts haven't loaded
    let none = null;
    let unverifiable = !linking.length || linking.some(blank);
    for (const [itemId, item] of sameBank) {
        const current = Object.values(state.accounts).filter((a) => a.itemId === itemId);
        const earlier = item.knownAccounts ?? [];
        // Accounts a login shared before still count (Relink can stop sharing one; it's still this login's).
        // Several accounts may match; name the first by label, so that doesn't depend on storage order either
        // (equal labels give the same answer whichever is picked).
        const first = (list) => list.filter(matches).sort((a, b) => byCode(label(a) ?? "", label(b) ?? ""))[0];
        const now = first(current);
        if (now) return { itemId, reason: DuplicateReason.SAME_ACCOUNT, account: label(now), previously: false };
        const before = first(earlier);
        if (before) previous ??= { itemId, reason: DuplicateReason.SAME_ACCOUNT, account: label(before), previously: true };
        // Nothing to compare with: accounts never loaded (Refresh accounts fixes that), or none shared right now
        // (only Relink, to share accounts, or unlinking does). Accounts shared before don't change that.
        if (item.accountsFetched === false) unloaded.push(itemId);
        else if (!current.length) none ??= { itemId, reason: DuplicateReason.NO_ACCOUNTS };
        if ([...current, ...earlier].some(blank)) unverifiable = true;
    }
    // A definite earlier match is proof, so it comes first; if another login hasn't loaded its accounts, say so too.
    if (previous) return unloaded.some((id) => id !== previous.itemId) ? { ...previous, alsoUnloaded: true } : previous;
    if (unloaded.length) return { itemId: unloaded[0], reason: DuplicateReason.ACCOUNTS_UNKNOWN };
    return none ?? (unverifiable ? { itemId: sameBank[0][0], reason: DuplicateReason.UNVERIFIABLE } : null);
}
