import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");

const validEnv = {
    PLAID_ENV: "sandbox",
    PLAID_CLIENT_ID: "client",
    PLAID_SECRET: "secret",
    ACTUAL_SERVER_URL: "http://127.0.0.1:9",
    ACTUAL_SERVER_PASSWORD: "pw",
};

/** Run the CLI like the Docker image does, with a throwaway config dir standing in for /config. */
function runCli(args, env = {}, { configDir = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid2actual-cli-"));
    try {
        const result = spawnSync(process.execPath, [entry, ...args], {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: dir, ...(configDir ? { PLAID2ACTUAL_CONFIG_DIR: dir } : {}), ...env },
            encoding: "utf8",
            timeout: 30_000,
        });
        return { code: result.status, out: result.stdout + result.stderr };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("--help lists the commands", () => {
    const { code, out } = runCli(["--help"]);
    assert.equal(code, 0);
    for (const cmd of ["setup", "import", "check", "relink", "unlink"]) assert.match(out, new RegExp(`\\b${cmd}\\b`));
});

test("no command prints a hint", () => {
    const { code, out } = runCli([]);
    assert.equal(code, 0);
    assert.match(out, /--help/);
});

// Exit code 2 tells the Docker loop to stop instead of retrying.
for (const [name, args, env, pattern] of [
    ["missing environment", ["import"], {}, /Missing environment variable/],
    ["unknown PLAID_ENV", ["import"], { ...validEnv, PLAID_ENV: "development" }, /PLAID_ENV must be one of/],
    ["unknown command", ["bogus"], validEnv, /Unknown command/],
    ["import before setup", ["import"], validEnv, /Run `docker compose run --rm --service-ports plaid2actual setup`/],
    ["invalid --since", ["import", "--since=06/01/2025"], validEnv, /--since must be formatted yyyy-MM-dd/],
    ["interactive command without a terminal", ["setup"], validEnv, /interactive/],
]) {
    test(`exits 2 for ${name}`, () => {
        const { code, out } = runCli(args, env);
        assert.equal(code, 2, out);
        assert.match(out, pattern);
    });
}

test("ls with nothing configured", () => {
    const { code, out } = runCli(["ls"], validEnv);
    assert.equal(code, 0, out);
    assert.match(out, /No syncing data found/);
});

test("ls shows connection usage in production", () => {
    assert.match(runCli(["ls"], { ...validEnv, PLAID_ENV: "production" }).out, /Plaid connections used: 0 of 10/);
    assert.match(runCli(["ls"], { ...validEnv, PLAID_ENV: "production", PLAID_ITEM_LIMIT: "-1" }).out, /no limit/);
    assert.doesNotMatch(runCli(["ls"], validEnv).out, /connections/, "sandbox Items don't count");
});

test("refuses to run outside the Docker image", () => {
    const { code, out } = runCli(["ls"], validEnv, { configDir: false });
    assert.equal(code, 2, out);
    assert.match(out, /runs in Docker/);
});
