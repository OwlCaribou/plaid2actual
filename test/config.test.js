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

test("the unlock key file is only used when it exists and is long enough", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { readUnlockKeyFile } = await import("../src/config.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2a-unlock-"));
    const write = (text) => {
        const f = path.join(dir, "key");
        fs.writeFileSync(f, text);
        return f;
    };
    assert.deepEqual(readUnlockKeyFile(path.join(dir, "nope")), { status: "missing" });
    assert.deepEqual(readUnlockKeyFile(write("short")), { status: "weak" });
    assert.deepEqual(readUnlockKeyFile(write("a".repeat(64))), { status: "weak" }, "one repeated character");
    assert.deepEqual(readUnlockKeyFile(write("correct horse battery staple correct horse")), { status: "weak" }, "a passphrase");
    assert.deepEqual(readUnlockKeyFile(dir), { status: "unreadable" }, "a directory, not a file");
    const hex = "0123456789abcdef".repeat(4);
    assert.deepEqual(readUnlockKeyFile(write(hex + "\n")), { status: "ok", secret: hex }, "a trailing newline is ignored");
});
