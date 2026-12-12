import { PlaidEnv } from "./plaid-env.js";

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
    if (!value) return PlaidEnv.PRODUCTION;
    if (value !== PlaidEnv.SANDBOX) throw new ConfigError(`PLAID2ACTUAL_TEST_PLAID_ENV can only be "${PlaidEnv.SANDBOX}" (got "${value}")`);
    return PlaidEnv.SANDBOX;
}
