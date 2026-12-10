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
