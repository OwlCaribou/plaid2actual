import { PlaidClient, PlaidEnvironment, PlaidError } from "plaid";
import { getAppConfigFromEnv } from "./config.js";

let client;

export function getPlaidClient() {
    if (!client) {
        const appConfig = getAppConfigFromEnv();
        client = new PlaidClient({
            environment: appConfig.PLAID_ENV === "production" ? PlaidEnvironment.Production : PlaidEnvironment.Sandbox,
            clientId: appConfig.PLAID_CLIENT_ID,
            secret: appConfig.PLAID_SECRET,
            maxRetries: 2,
        });
    }
    return client;
}

/** Plaid error code (e.g. ITEM_LOGIN_REQUIRED) if `e` is a Plaid API error. */
export function plaidErrorCode(e) {
    return e instanceof PlaidError ? e.body?.error_code : undefined;
}

/** Human-readable description of an error, without leaking request headers/secrets. */
export function describeError(e) {
    if (e instanceof PlaidError && e.body) {
        const { error_code, error_message, request_id } = e.body;
        // Most often a Sandbox secret used with PLAID_ENV=production, or the other way around.
        const hint = error_code === "INVALID_API_KEYS"
            ? ` Check that PLAID_SECRET is the ${getAppConfigFromEnv().PLAID_ENV === "production" ? "Production" : "Sandbox"} secret, matching PLAID_ENV.`
            : "";
        return `${error_code || "PLAID_ERROR"}: ${error_message || e.message}${request_id ? ` (request_id ${request_id})` : ""}${hint}`;
    }
    return e?.message || String(e);
}

/**
 * Pull every update for an Item since `cursor` via /transactions/sync.
 * Per Plaid's guidance, if the data changes mid-pagination the whole loop restarts from the original cursor.
 *
 * @param {string} accessToken
 * @param {string | undefined} cursor saved `next_cursor` from the previous run; empty for the first sync
 * @param {import("plaid").PlaidClient} [plaid] client to use (injectable for tests)
 * @returns {Promise<{added: any[], modified: any[], removed: any[], nextCursor: string, accounts: any[], status?: string}>}
 */
export async function syncItemTransactions(accessToken, cursor, plaid = getPlaidClient()) {
    const MAX_ATTEMPTS = 3;

    for (let attempt = 1; ; attempt++) {
        const added = [];
        const modified = [];
        const removed = [];
        let accounts = [];
        let status;
        let next = cursor || undefined;

        try {
            let hasMore = true;
            while (hasMore) {
                const page = await plaid.transactions.sync({
                    access_token: accessToken,
                    cursor: next,
                    count: 500,
                });
                added.push(...page.added);
                modified.push(...page.modified);
                removed.push(...page.removed);
                accounts = page.accounts || accounts;
                status = page.transactions_update_status;
                hasMore = page.has_more;
                next = page.next_cursor;
            }
            return { added, modified, removed, nextCursor: next, accounts, status };
        } catch (e) {
            if (plaidErrorCode(e) === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < MAX_ATTEMPTS) {
                continue;
            }
            throw e;
        }
    }
}
