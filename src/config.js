import fs from "node:fs";
import { PlaidEnv } from "./plaid-env.js";
import { MIN_UNLOCK_SECRET } from "./secrets.js";

/** Port the web UI listens on inside the container. Publish a different host port to change it. */
export const PORT = 3000;

/** Where Docker mounts the optional unlock key (a Docker secret named unlock_key). */
export const UNLOCK_KEY_FILE = "/run/secrets/unlock_key";

/**
 * The unlock key file, for "keep importing after a restart". It must look random: a single word of at least 32
 * characters with at least 12 different ones (`openssl rand -hex 32` does). That only catches obvious mistakes (a
 * passphrase, a repeated character), not a patterned string: the file's own randomness is the protection.
 * @returns {{status: "missing" | "unreadable" | "weak" | "ok", secret?: string}}
 */
export function readUnlockKeyFile(file = UNLOCK_KEY_FILE) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8").trim();
    } catch (e) {
        return { status: e?.code === "ENOENT" ? "missing" : "unreadable" };
    }
    const random = text.length >= MIN_UNLOCK_SECRET && !/\s/.test(text) && new Set(text).size >= 12;
    return random ? { status: "ok", secret: text } : { status: "weak" };
}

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
