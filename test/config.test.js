import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAppConfig, ConfigError, configDir, actualDataDir } from "../config.js";

const base = {
    PLAID_ENV: "sandbox",
    PLAID_CLIENT_ID: "client",
    PLAID_SECRET: "secret",
    ACTUAL_SERVER_URL: "http://actual:5006",
    ACTUAL_SERVER_PASSWORD: "pw",
};

test("applies defaults", () => {
    const c = parseAppConfig(base);
    assert.deepEqual(c.PLAID_COUNTRY_CODES, ["US"]);
    assert.equal(c.PLAID_ITEM_LIMIT, 10);
    assert.equal(c.ACTUAL_SERVER_ENCRYPTION_PASSWORD, "");
});

test("parses lists and trims values", () => {
    const c = parseAppConfig({
        ...base,
        PLAID_COUNTRY_CODES: "US, CA ,",
        PLAID_ENV: " Production ",
    });
    assert.deepEqual(c.PLAID_COUNTRY_CODES, ["US", "CA"]);
    assert.equal(c.PLAID_ENV, "production");
});

test("rejects an unknown PLAID_ENV", () => {
    assert.throws(() => parseAppConfig({ ...base, PLAID_ENV: "development" }), (e) => e instanceof ConfigError && /PLAID_ENV must be one of sandbox, production/.test(e.message));
});

test("PLAID_ITEM_LIMIT accepts a positive number or -1 for unlimited", () => {
    assert.equal(parseAppConfig({ ...base, PLAID_ITEM_LIMIT: "25" }).PLAID_ITEM_LIMIT, 25);
    assert.equal(parseAppConfig({ ...base, PLAID_ITEM_LIMIT: "-1" }).PLAID_ITEM_LIMIT, -1);
});

test("encryption password is optional", () => {
    assert.doesNotThrow(() => parseAppConfig({ ...base, ACTUAL_SERVER_ENCRYPTION_PASSWORD: "" }));
});

test("reports every missing required variable", () => {
    assert.throws(
        () => parseAppConfig({}),
        (e) => e instanceof ConfigError &&
            ["PLAID_ENV", "PLAID_CLIENT_ID", "PLAID_SECRET", "ACTUAL_SERVER_URL", "ACTUAL_SERVER_PASSWORD"].every((k) => e.message.includes(k))
    );
});

test("PLAID_ENV has no default", () => {
    const { PLAID_ENV, ...noEnv } = base;
    assert.throws(() => parseAppConfig(noEnv), (e) => e instanceof ConfigError && /PLAID_ENV/.test(e.message));
});

test("state lives under PLAID2ACTUAL_CONFIG_DIR, which only the Docker image sets", () => {
    const saved = process.env.PLAID2ACTUAL_CONFIG_DIR;
    try {
        delete process.env.PLAID2ACTUAL_CONFIG_DIR;
        assert.throws(() => configDir(), (e) => e instanceof ConfigError && /runs in Docker/.test(e.message));
        process.env.PLAID2ACTUAL_CONFIG_DIR = "/config";
        assert.equal(actualDataDir("default_production"), "/config/actual-data/default_production");
    } finally {
        if (saved === undefined) delete process.env.PLAID2ACTUAL_CONFIG_DIR;
        else process.env.PLAID2ACTUAL_CONFIG_DIR = saved;
    }
});

for (const [name, env, pattern] of [
    ["zero item limit", { PLAID_ITEM_LIMIT: "0" }, /PLAID_ITEM_LIMIT/],
    ["negative item limit other than -1", { PLAID_ITEM_LIMIT: "-5" }, /PLAID_ITEM_LIMIT/],
    ["non-numeric item limit", { PLAID_ITEM_LIMIT: "lots" }, /PLAID_ITEM_LIMIT/],
]) {
    test(`rejects ${name}`, () => {
        assert.throws(() => parseAppConfig({ ...base, ...env }), (e) => e instanceof ConfigError && pattern.test(e.message));
    });
}
