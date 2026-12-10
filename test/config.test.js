import { test } from "node:test";
import assert from "node:assert/strict";
import { configDir, secretKey, ConfigError } from "../config.js";

test("configDir is required (only the Docker image sets it)", () => {
    assert.throws(() => configDir({}), (e) => e instanceof ConfigError && /runs in Docker/.test(e.message));
    assert.equal(configDir({ PLAID2ACTUAL_CONFIG_DIR: "/config" }), "/config");
});

for (const [name, env] of [
    ["missing", {}],
    ["empty", { SECRET_KEY: "" }],
    ["too short", { SECRET_KEY: "x".repeat(31) }],
]) {
    test(`SECRET_KEY ${name} is rejected with a hint`, () => {
        assert.throws(() => secretKey(env), (e) => e instanceof ConfigError && /openssl rand -hex 32/.test(e.message));
    });
}

test("SECRET_KEY of 32+ characters is accepted", () => {
    assert.equal(secretKey({ SECRET_KEY: "k".repeat(32) }), "k".repeat(32));
});
