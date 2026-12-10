import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAppConfig, ConfigError } from "../config.js";

const base = {
    PLAID_CLIENT_ID: "client",
    PLAID_SECRET: "secret",
    ACTUAL_SERVER_URL: "http://actual:5006",
    ACTUAL_SERVER_PASSWORD: "pw",
};

test("applies defaults", () => {
    const c = parseAppConfig(base);
    assert.equal(c.PLAID_ENV, "sandbox");
    assert.equal(c.APP_PORT, 3000);
    assert.equal(c.APP_BIND_ADDRESS, "127.0.0.1");
    assert.equal(c.APP_URL, "http://localhost");
    assert.deepEqual(c.PLAID_PRODUCTS, ["transactions"]);
    assert.deepEqual(c.PLAID_COUNTRY_CODES, ["US"]);
    assert.equal(c.PLAID_DAYS_REQUESTED, 730);
    assert.equal(c.PLAID_ITEM_LIMIT, 10);
    assert.equal(c.ACTUAL_SERVER_ENCRYPTION_PASSWORD, "");
    assert.equal(c.ACTUAL_BUDGET_SYNC_ID, "");
});

test("parses lists and trims values", () => {
    const c = parseAppConfig({
        ...base,
        PLAID_COUNTRY_CODES: "US, CA ,",
        PLAID_ENV: " Production ",
        APP_URL: "https://plaid.example.com/",
        ACTUAL_BUDGET_SYNC_ID: "  abc  ",
    });
    assert.deepEqual(c.PLAID_COUNTRY_CODES, ["US", "CA"]);
    assert.equal(c.PLAID_ENV, "production");
    assert.equal(c.APP_URL, "https://plaid.example.com");
    assert.equal(c.ACTUAL_BUDGET_SYNC_ID, "abc");
});

test("rejects the retired development environment", () => {
    assert.throws(() => parseAppConfig({ ...base, PLAID_ENV: "development" }), (e) => e instanceof ConfigError && /retired/.test(e.message));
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
            ["PLAID_CLIENT_ID", "PLAID_SECRET", "ACTUAL_SERVER_URL", "ACTUAL_SERVER_PASSWORD"].every((k) => e.message.includes(k))
    );
});

test("falls back to the legacy per-environment secret for the selected environment", () => {
    const { PLAID_SECRET, ...noSecret } = base;
    const legacy = { ...noSecret, PLAID_SECRET_SANDBOX: "sb", PLAID_SECRET_PRODUCTION: "prod" };
    assert.equal(parseAppConfig(legacy).PLAID_SECRET, "sb");
    assert.equal(parseAppConfig({ ...legacy, PLAID_ENV: "production" }).PLAID_SECRET, "prod");
    // PLAID_SECRET wins over the legacy names.
    assert.equal(parseAppConfig({ ...legacy, PLAID_SECRET: "new" }).PLAID_SECRET, "new");
    // The other environment's secret doesn't count.
    assert.throws(() => parseAppConfig({ ...noSecret, PLAID_SECRET_SANDBOX: "sb", PLAID_ENV: "production" }), ConfigError);
});

for (const [name, env, pattern] of [
    ["non-numeric port", { APP_PORT: "abc" }, /APP_PORT/],
    ["out-of-range port", { APP_PORT: "70000" }, /APP_PORT/],
    ["too many history days", { PLAID_DAYS_REQUESTED: "731" }, /PLAID_DAYS_REQUESTED/],
    ["zero history days", { PLAID_DAYS_REQUESTED: "0" }, /PLAID_DAYS_REQUESTED/],
    ["zero item limit", { PLAID_ITEM_LIMIT: "0" }, /PLAID_ITEM_LIMIT/],
    ["negative item limit other than -1", { PLAID_ITEM_LIMIT: "-5" }, /PLAID_ITEM_LIMIT/],
    ["non-numeric item limit", { PLAID_ITEM_LIMIT: "lots" }, /PLAID_ITEM_LIMIT/],
]) {
    test(`rejects ${name}`, () => {
        assert.throws(() => parseAppConfig({ ...base, ...env }), (e) => e instanceof ConfigError && pattern.test(e.message));
    });
}
