#!/usr/bin/env node
import path from "node:path";
import { configDir, secretKey, PORT, ConfigError } from "./config.js";
import { createCipher } from "./secrets.js";
import { openDb } from "./db.js";
import { createActualRunner } from "./actual.js";
import { createService } from "./service.js";
import { createScheduler } from "./scheduler.js";
import { buildApp } from "./server.js";

async function main() {
    const dir = configDir();
    const cipher = createCipher(secretKey());
    const db = await openDb(path.join(dir, "db.json"));
    const actual = createActualRunner({ dataRoot: path.join(dir, "actual-data") });
    const service = createService({ db, cipher, actual });
    const scheduler = createScheduler({ db, service });
    const app = buildApp({ db, cipher, service, logLevel: process.env.DEBUG ? "info" : "error" });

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
