import path from "node:path";
import Conf from "conf";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const VALID_PLAID_ENVS = ["sandbox", "production"];

/**
 * Invalid or missing configuration. The CLI exits with code 2 for these so the Docker loop
 * stops instead of retrying something that can't succeed.
 */
export class ConfigError extends Error {
    name = "ConfigError";
}

/** Set by the Dockerfile: keep all state under the /config volume. Internal, not a user setting. */
export const IN_DOCKER = process.env.PLAID2ACTUAL_DOCKER === "true";
const DOCKER_CONFIG_DIR = "/config";

/** Where Actual's local budget cache lives. */
export function actualDataDir(user) {
    return IN_DOCKER
        ? path.join(DOCKER_CONFIG_DIR, "actual-data", user)
        : path.join("temp_data_actual", user);
}

const list = (value, fallback) => (value || fallback).split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Build the app configuration from an environment object (process.env in practice).
 * @param {Record<string, string | undefined>} env
 */
export function parseAppConfig(env) {
    const PLAID_ENV = (env.PLAID_ENV || "sandbox").trim().toLowerCase();

    if (!VALID_PLAID_ENVS.includes(PLAID_ENV)) {
        throw new ConfigError(
            `PLAID_ENV must be one of ${VALID_PLAID_ENVS.join(", ")} (got "${PLAID_ENV}"). ` +
            `Plaid retired the "development" environment in 2024; use "production" instead.`
        );
    }

    // PLAID_SECRET is the secret for PLAID_ENV. The per-environment names are from the original actualplaid.
    const legacySecret = PLAID_ENV === "production" ? env.PLAID_SECRET_PRODUCTION : env.PLAID_SECRET_SANDBOX;

    const appConfig = {
        APP_PORT: Number(env.APP_PORT || 3000),
        APP_BIND_ADDRESS: env.APP_BIND_ADDRESS || "127.0.0.1",
        APP_URL: (env.APP_URL || "http://localhost").replace(/\/+$/, ""),

        PLAID_CLIENT_ID: env.PLAID_CLIENT_ID || "",
        PLAID_SECRET: env.PLAID_SECRET || legacySecret || "",
        PLAID_ENV,
        PLAID_PRODUCTS: list(env.PLAID_PRODUCTS, "transactions"),
        PLAID_COUNTRY_CODES: list(env.PLAID_COUNTRY_CODES, "US"),
        PLAID_LANGUAGE: env.PLAID_LANGUAGE || "en",
        // How much history to request when a bank is first linked (Plaid max: 730).
        PLAID_DAYS_REQUESTED: Number(env.PLAID_DAYS_REQUESTED || 730),
        // Production Items (bank connections) your Plaid plan allows. Trial: 10. -1 = unlimited.
        PLAID_ITEM_LIMIT: Number(env.PLAID_ITEM_LIMIT || 10),
        // Optional; only needed for OAuth institutions when linking from a mobile browser.
        PLAID_REDIRECT_URI: env.PLAID_REDIRECT_URI || "",

        ACTUAL_SERVER_URL: env.ACTUAL_SERVER_URL || "",
        ACTUAL_SERVER_PASSWORD: env.ACTUAL_SERVER_PASSWORD || "",
        // Optional; only needed if the budget file is end-to-end encrypted.
        ACTUAL_SERVER_ENCRYPTION_PASSWORD: env.ACTUAL_SERVER_ENCRYPTION_PASSWORD || "",
        // Optional; asked for interactively (and remembered) if unset.
        ACTUAL_BUDGET_SYNC_ID: (env.ACTUAL_BUDGET_SYNC_ID || "").trim(),
    };

    const required = ["PLAID_CLIENT_ID", "PLAID_SECRET", "ACTUAL_SERVER_URL", "ACTUAL_SERVER_PASSWORD"];
    const missing = required.filter((key) => !appConfig[key]);
    if (missing.length) {
        throw new ConfigError(`Missing environment variable(s): ${missing.join(", ")}. See .env.sample.`);
    }

    if (!Number.isInteger(appConfig.APP_PORT) || appConfig.APP_PORT < 1 || appConfig.APP_PORT > 65535) {
        throw new ConfigError(`APP_PORT must be a port number (got "${env.APP_PORT}")`);
    }
    if (!Number.isInteger(appConfig.PLAID_DAYS_REQUESTED) || appConfig.PLAID_DAYS_REQUESTED < 1 || appConfig.PLAID_DAYS_REQUESTED > 730) {
        throw new ConfigError(`PLAID_DAYS_REQUESTED must be a whole number from 1 to 730 (got "${env.PLAID_DAYS_REQUESTED}")`);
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

/**
 * Per-user, per-Plaid-environment persistent store (access tokens, account mappings, sync cursors).
 * Outside Docker, projectName matches the original package name so existing configs keep working.
 */
export function getConf(username) {
    const key = `${username}_${getAppConfigFromEnv().PLAID_ENV}`;
    const conf = new Conf({
        projectName: "actualplaid-cli",
        configName: key,
        ...(IN_DOCKER ? { cwd: DOCKER_CONFIG_DIR } : {}),
    });
    conf.set("user", key);
    return conf;
}
