import { test } from "node:test";
import assert from "node:assert/strict";
import { configDir, plaidEnvFromEnv, ConfigError } from "../src/config.js";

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
