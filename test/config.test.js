import { test } from "node:test";
import assert from "node:assert/strict";
import { configDir, plaidEnvFromEnv, daysBackToSyncFromEnv, ConfigError } from "../config.js";

test("configDir is required (only the Docker image sets it)", () => {
    assert.throws(() => configDir({}), (e) => e instanceof ConfigError && /runs in Docker/.test(e.message));
    assert.equal(configDir({ PLAID2ACTUAL_CONFIG_DIR: "/config" }), "/config");
});

test("Plaid is Production unless the test-only switch asks for Sandbox", () => {
    assert.equal(plaidEnvFromEnv({}), "production");
    assert.equal(plaidEnvFromEnv({ PLAID2ACTUAL_TEST_PLAID_ENV: "" }), "production");
    assert.equal(plaidEnvFromEnv({ PLAID2ACTUAL_TEST_PLAID_ENV: "sandbox" }), "sandbox");
    for (const bad of ["production", "Sandbox", "development"]) {
        assert.throws(() => plaidEnvFromEnv({ PLAID2ACTUAL_TEST_PLAID_ENV: bad }), (e) => e instanceof ConfigError, bad);
    }
});

test("DAYS_BACK_TO_SYNC defaults to Plaid's maximum and must be 1-730", () => {
    assert.equal(daysBackToSyncFromEnv({}), 730);
    assert.equal(daysBackToSyncFromEnv({ DAYS_BACK_TO_SYNC: " " }), 730);
    assert.equal(daysBackToSyncFromEnv({ DAYS_BACK_TO_SYNC: "90" }), 90);
    assert.equal(daysBackToSyncFromEnv({ DAYS_BACK_TO_SYNC: "1" }), 1);
    for (const bad of ["0", "731", "-5", "30.5", "ninety"]) {
        assert.throws(() => daysBackToSyncFromEnv({ DAYS_BACK_TO_SYNC: bad }), (e) => e instanceof ConfigError && /DAYS_BACK_TO_SYNC/.test(e.message), bad);
    }
});
