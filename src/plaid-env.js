/**
 * The Plaid environments this app knows. Users always get PRODUCTION; SANDBOX is only for tests and the test
 * compose file. Use these instead of the bare strings.
 */
export const PlaidEnv = Object.freeze({ PRODUCTION: "production", SANDBOX: "sandbox" });

/** Every valid environment name. */
export const PLAID_ENVS = Object.freeze(Object.values(PlaidEnv));
