import path from "node:path";
import Conf from "conf";

const VALID_PLAID_ENVS = ["sandbox", "production"];

/** Plaid Link page served by `setup`/`relink` inside the container. Publish a different host port to change it. */
export const LINK_PORT = 3000;
export const LINK_BIND_ADDRESS = "0.0.0.0";

/**
 * Invalid or missing configuration. The CLI exits with code 2 for these so the Docker loop
 * stops instead of retrying something that can't succeed.
 */
export class ConfigError extends Error {
    name = "ConfigError";
}

/**
 * Directory holding all state (linked banks, mappings, sync cursors, Actual's budget cache).
 * Set to /config by the Dockerfile (tests point it at a temp dir). Internal, not a user setting.
 */
export function configDir() {
    const dir = process.env.PLAID2ACTUAL_CONFIG_DIR;
    if (!dir) {
        throw new ConfigError(
            "plaid2actual runs in Docker. See https://github.com/OwlCaribou/plaid2actual#installation"
        );
    }
    return dir;
}

/** Where Actual's local budget cache lives. */
export function actualDataDir(user) {
    return path.join(configDir(), "actual-data", user);
}

const list = (value, fallback) => (value || fallback).split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Build the app configuration from an environment object (process.env in practice).
 * @param {Record<string, string | undefined>} env
 */
export function parseAppConfig(env) {
    const appConfig = {
        PLAID_ENV: (env.PLAID_ENV || "").trim().toLowerCase(),
        PLAID_CLIENT_ID: env.PLAID_CLIENT_ID || "",
        PLAID_SECRET: env.PLAID_SECRET || "",
        PLAID_COUNTRY_CODES: list(env.PLAID_COUNTRY_CODES, "US"),
        // Production Items (bank connections) your Plaid plan allows. Trial: 10. -1 = unlimited.
        PLAID_ITEM_LIMIT: Number(env.PLAID_ITEM_LIMIT || 10),
        // Optional; only needed for OAuth institutions when linking from a mobile browser.
        PLAID_REDIRECT_URI: env.PLAID_REDIRECT_URI || "",

        ACTUAL_SERVER_URL: env.ACTUAL_SERVER_URL || "",
        ACTUAL_SERVER_PASSWORD: env.ACTUAL_SERVER_PASSWORD || "",
        // Optional; only needed if the budget file is end-to-end encrypted.
        ACTUAL_SERVER_ENCRYPTION_PASSWORD: env.ACTUAL_SERVER_ENCRYPTION_PASSWORD || "",
    };

    const required = ["PLAID_ENV", "PLAID_CLIENT_ID", "PLAID_SECRET", "ACTUAL_SERVER_URL", "ACTUAL_SERVER_PASSWORD"];
    const missing = required.filter((key) => !appConfig[key]);
    if (missing.length) {
        throw new ConfigError(`Missing environment variable(s): ${missing.join(", ")}. See the Parameters table in README.md.`);
    }

    if (!VALID_PLAID_ENVS.includes(appConfig.PLAID_ENV)) {
        throw new ConfigError(`PLAID_ENV must be one of ${VALID_PLAID_ENVS.join(", ")} (got "${appConfig.PLAID_ENV}")`);
    }

    if (!Number.isInteger(appConfig.PLAID_ITEM_LIMIT) || (appConfig.PLAID_ITEM_LIMIT < 1 && appConfig.PLAID_ITEM_LIMIT !== -1)) {
        throw new ConfigError(`PLAID_ITEM_LIMIT must be a positive whole number, or -1 for unlimited (got "${env.PLAID_ITEM_LIMIT}")`);
    }

    return appConfig;
}

let cachedAppConfig;

export function getAppConfigFromEnv() {
    cachedAppConfig ??= parseAppConfig(process.env);
    return cachedAppConfig;
}

/** Per-user, per-Plaid-environment persistent store (access tokens, account mappings, sync cursors). */
export function getConf(username) {
    const key = `${username}_${getAppConfigFromEnv().PLAID_ENV}`;
    const conf = new Conf({ cwd: configDir(), configName: key });
    conf.set("user", key);
    return conf;
}
