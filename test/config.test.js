import { test } from "node:test";
import assert from "node:assert/strict";
import { configDir, ConfigError } from "../config.js";

test("configDir is required (only the Docker image sets it)", () => {
    assert.throws(() => configDir({}), (e) => e instanceof ConfigError && /runs in Docker/.test(e.message));
    assert.equal(configDir({ PLAID2ACTUAL_CONFIG_DIR: "/config" }), "/config");
});
