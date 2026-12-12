#!/usr/bin/env node
import path from "node:path";
import { PlaidEnv } from "./plaid-env.js";
import { configDir, plaidEnvFromEnv, readUnlockKeyFile, PORT, ConfigError } from "./config.js";
import { createKeyring } from "./secrets.js";
import { openDb } from "./db.js";
import { createActualRunner } from "./actual.js";
import { createService } from "./service.js";
import { createScheduler } from "./scheduler.js";
import { buildApp } from "./server.js";

async function main() {
    const dir = configDir();
    // Saved credentials are encrypted with each user's password; they're unlocked in memory at login.
    const keys = createKeyring();
    const db = await openDb(path.join(dir, "db.json"));
    const actual = createActualRunner({ dataRoot: path.join(dir, "actual-data") });
    const plaidEnv = plaidEnvFromEnv();
    if (plaidEnv === PlaidEnv.SANDBOX) {
        console.warn("TEST MODE: using Plaid Sandbox (fake banks and transactions). Never use this for your real budget.");
    }
    const service = createService({ db, keys, actual, plaidEnv, unlockKeyFile: readUnlockKeyFile });
    try {
        for (const r of service.unlockAtStartup()) {
            console.log(r.unlocked ? "Unlocked your saved credentials with the unlock key file: imports continue after this restart." : `Imports are waiting for a login: ${r.reason}.`);
        }
    } catch (e) {
        // Never block startup: staying locked until a login is always safe.
        console.error(`Could not unlock automatically: ${e.message}. Log in to resume imports.`);
    }
    const scheduler = createScheduler({ db, service });
    const app = buildApp({ db, keys, service, logLevel: process.env.DEBUG ? "info" : "error" });

    await app.listen({ port: PORT, host: "0.0.0.0" });
    console.log(`plaid2actual is running on port ${PORT}`);
    scheduler.start();

    const shutdown = async () => {
        await scheduler.stop();
        await app.close();
        process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
}

main().catch((e) => {
    console.error(`Error: ${e.message}`);
    // 2 = configuration problem that retrying won't fix.
    process.exit(e instanceof ConfigError ? 2 : 1);
});
