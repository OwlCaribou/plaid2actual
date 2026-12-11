/** Port the web UI listens on inside the container. Publish a different host port to change it. */
export const PORT = 3000;

/**
 * Invalid or missing configuration that retrying can't fix. The process exits with code 2 for these.
 */
export class ConfigError extends Error {
    name = "ConfigError";
}

/**
 * Directory holding all state (db.json and Actual's budget caches).
 * Set to /config by the Dockerfile (tests use a temp dir). Internal, not a user setting.
 */
export function configDir(env = process.env) {
    const dir = env.PLAID2ACTUAL_CONFIG_DIR;
    if (!dir) {
        throw new ConfigError("plaid2actual runs in Docker. See https://github.com/OwlCaribou/plaid2actual#installation");
    }
    return dir;
}

/**
 * Plaid environment. Always Production for users; PLAID2ACTUAL_TEST_PLAID_ENV=sandbox (set only by
 * docker-compose.test.yml, deliberately undocumented) switches to Plaid's test banks for local testing.
 */
export function plaidEnvFromEnv(env = process.env) {
    const value = env.PLAID2ACTUAL_TEST_PLAID_ENV;
    if (!value) return "production";
    if (value !== "sandbox") throw new ConfigError(`PLAID2ACTUAL_TEST_PLAID_ENV can only be "sandbox" (got "${value}")`);
    return "sandbox";
}

/**
 * DAYS_BACK_TO_SYNC: how many days of history to import from a newly linked bank (Plaid allows 1–730).
 * Requested from Plaid when the bank is linked, and applied on each bank's first import.
 */
export function daysBackToSyncFromEnv(env = process.env) {
    const raw = env.DAYS_BACK_TO_SYNC;
    if (raw === undefined || raw.trim() === "") return 730;
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 730) {
        throw new ConfigError(`DAYS_BACK_TO_SYNC must be a whole number of days from 1 to 730 (got "${raw}")`);
    }
    return days;
}
