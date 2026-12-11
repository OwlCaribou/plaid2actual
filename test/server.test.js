import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actual from "@actual-app/api";
import { PlaidError } from "plaid";
import { openDb } from "../db.js";
import crypto from "node:crypto";
import { createCipher, createKeyring } from "../secrets.js";
import { createService } from "../service.js";
import { buildApp } from "../server.js";
import { ActualError } from "../actual.js";

const PLAID_SECRET = "plaid-secret-value-123";
const ACTUAL_PASSWORD = "actual-password-value-456";
const ACCESS_TOKEN = "access-sandbox-token-789";

// --- A real, throwaway Actual budget, used through a fake runner --------------------------------

let actualDir;
let checking;
let card;
let actualFails = false;
/** Optional wrapper around the Actual API, to simulate Actual-side errors. */
let wrapApi = (api) => api;
const runnerCalls = [];
const runner = {
    async listBudgets(userId, creds) {
        runnerCalls.push({ op: "budgets", creds });
        if (actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return [{ name: "Test budget", value: "g1" }];
    },
    async withBudget(userId, creds, fn) {
        runnerCalls.push({ op: "budget", creds });
        if (actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return fn(wrapApi(actual));
    },
};

before(async () => {
    actualDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2a-server-actual-"));
    await actual.init({ dataDir: actualDir, verbose: false });
    let budgetId;
    await actual.runImport("p2a-server-test", async () => {
        checking = await actual.createAccount({ name: "Checking", offbudget: false }, 0);
        card = await actual.createAccount({ name: "Card", offbudget: false }, 0);
        budgetId = (await actual.getBudgets()).find((b) => b.name === "p2a-server-test")?.id;
    });
    await actual.loadBudget(budgetId);
});

after(async () => {
    await actual.shutdown();
    fs.rmSync(actualDir, { recursive: true, force: true });
});

// --- Fake Plaid ---------------------------------------------------------------------------------

const plaidError = (code, message = code) =>
    new PlaidError({ message, statusCode: 400, body: { error_code: code, error_message: message, request_id: "req1" } });

function fakePlaid() {
    const p = {
        calls: [],
        settings: [],
        /** cursor ("" for the first sync) → page, or an Error to throw */
        syncPages: {},
        accounts: [
            { account_id: "acc-chk", name: "Plaid Checking", mask: "1111", type: "depository", subtype: "checking", balances: { current: 0 } },
            { account_id: "acc-card", name: "Plaid Card", mask: "2222", type: "credit", subtype: "credit card", balances: { current: 0 } },
        ],
        removeFails: false,
        linkError: null,
        accountsError: null,
        nextItem: 1,
    };
    const client = {
        link: {
            createToken: async (req) => {
                p.calls.push({ op: "link", req });
                if (p.linkError) throw p.linkError;
                return { link_token: "link-token-1" };
            },
        },
        item: {
            exchangePublicToken: async ({ public_token }) => {
                p.calls.push({ op: "exchange", public_token });
                const n = p.nextItem++;
                return { access_token: n === 1 ? ACCESS_TOKEN : `${ACCESS_TOKEN}-${n}`, item_id: `item-${n}` };
            },
            remove: async (req) => {
                p.calls.push({ op: "remove", req });
                if (p.removeFails) throw plaidError("ITEM_NOT_FOUND");
                return {};
            },
        },
        accounts: {
            get: async (req) => {
                p.calls.push({ op: "accounts", req });
                if (p.accountsError) throw p.accountsError;
                return { item: { institution_id: "ins_1", institution_name: "Test Bank" }, accounts: p.accounts };
            },
        },
        institutions: { getById: async () => ({ institution: { name: "Test Bank" } }) },
        transactions: {
            sync: async (req) => {
                p.calls.push({ op: "sync", req });
                const page = p.syncPages[req.cursor ?? ""];
                if (page instanceof Error) throw page;
                return { added: [], modified: [], removed: [], has_more: false, next_cursor: req.cursor ?? "c0", accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...page };
            },
        },
    };
    p.factory = (settings) => {
        p.settings.push(settings);
        return client;
    };
    return p;
}

const tx = (id, account_id, date, amount, extra = {}) => ({
    transaction_id: id, account_id, date, amount, name: `RAW ${id}`, merchant_name: `Shop ${id}`, pending: false, pending_transaction_id: null, ...extra,
});

// --- App helpers --------------------------------------------------------------------------------

async function makeApp({ plaidEnv = "production", daysBackToSync } = {}) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2a-server-")), "db.json");
    const db = await openDb(file);
    const plaid = fakePlaid();
    let now = Date.parse("2025-07-01T12:00:00Z");
    const clock = () => new Date(now);
    // A "process": its own keyring and session key, like one run of the container.
    const boot = async () => {
        const keys = createKeyring();
        const service = createService({ db, keys, actual: runner, plaidFactory: plaid.factory, clock, plaidEnv, ...(daysBackToSync ? { daysBackToSync } : {}) });
        const app = buildApp({ db, keys, service, clock });
        await app.ready();
        return { keys, service, app };
    };
    let { keys, service, app } = await boot();

    const ctx = {
        db, file, plaid,
        get app() { return app; },
        get keys() { return keys; },
        get service() { return service; },
        /** Simulate a container restart: same database, fresh memory. */
        async restart() {
            ({ keys, service, app } = await boot());
        },
        advance: (ms) => (now += ms),
        cookie: null,
        async call(method, url, payload, { cookie = ctx.cookie, headers = {} } = {}) {
            const res = await app.inject({ method, url, payload, headers: { ...(cookie ? { cookie } : {}), ...headers } });
            let body;
            try {
                body = res.json();
            } catch {
                body = res.body;
            }
            return { status: res.statusCode, body, res };
        },
        raw: () => fs.readFileSync(file, "utf8"),
    };
    return ctx;
}

const sessionCookie = (res) => {
    const c = res.cookies.find((c) => c.name === "p2a_session");
    return c && `${c.name}=${c.value}`;
};

async function signUp(ctx, password = "correct horse battery") {
    const r = await ctx.call("POST", "/api/setup", { password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ctx.cookie = sessionCookie(r.res);
    return r;
}

async function configure(ctx) {
    await signUp(ctx);
    let r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: "US, CA" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", password: ACTUAL_PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function linkBank(ctx) {
    const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "public-1", institutionId: "ins_1", accountMasks: ["1111", "2222"] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
}

// --- Tests --------------------------------------------------------------------------------------

describe("account setup and login", () => {
    test("first visit asks for a password, creates the only account and signs in", async () => {
        const ctx = await makeApp();
        assert.deepEqual((await ctx.call("GET", "/api/session")).body, { setupRequired: true, locked: false, user: null });

        const r = await signUp(ctx);
        assert.deepEqual(Object.keys(r.body.user), ["id"], "no username");
        assert.ok(ctx.cookie);
        const cookie = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cookie.httpOnly, true);
        assert.equal(cookie.sameSite, "Strict");

        const session = await ctx.call("GET", "/api/session");
        assert.equal(session.body.setupRequired, false);
        assert.equal(session.body.user.id, r.body.user.id);

        // Only one account, ever: the password can't be replaced through setup.
        const again = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(again.status, 409);
        assert.equal(ctx.db.read().users.length, 1);

        // Neither the password nor a hash of it is stored: only the data key, wrapped with a key derived from it.
        assert.ok(!ctx.raw().includes("correct horse battery"));
        assert.deepEqual(Object.keys(ctx.db.read().users[0].keys).sort(), ["kdf", "salt", "wrappedKey"]);
        assert.equal(ctx.db.read().users[0].passwordHash, undefined);
    });

    for (const [name, body, pattern] of [
        ["a short password", { password: "short" }, /at least 10/],
        ["a missing password", {}, /at least 10/],
        ["a huge password", { password: "x".repeat(1025) }, /too long/],
    ]) {
        test(`setup rejects ${name}`, async () => {
            const ctx = await makeApp();
            const r = await ctx.call("POST", "/api/setup", body);
            assert.equal(r.status, 400);
            assert.match(r.body.error, pattern);
            assert.equal(ctx.db.read().users.length, 0);
        });
    }

    test("login takes just the password", async () => {
        const ctx = await makeApp();
        const early = await ctx.call("POST", "/api/login", { password: "correct horse battery" });
        assert.equal(early.status, 409, "no password has been created yet");
        await signUp(ctx);
        const bad = await ctx.call("POST", "/api/login", { password: "wrong password" }, { cookie: null });
        assert.equal(bad.status, 401);
        assert.equal(bad.body.error, "Wrong password.");
        assert.equal(sessionCookie(bad.res), undefined);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(ok.status, 200);
        assert.ok(sessionCookie(ok.res));
    });

    test("too many failed logins lock the address out for a minute", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            assert.equal((await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null })).status, 401);
        }
        const locked = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(locked.status, 429);
        assert.ok(Number(locked.res.headers["retry-after"]) > 0);

        ctx.advance(61_000);
        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
    });

    test("logout clears the session cookie", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const r = await ctx.call("POST", "/api/logout");
        const cleared = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cleared.value, "");
    });

    test("only JSON bodies are accepted", async () => {
        const ctx = await makeApp();
        const r = await ctx.call("POST", "/api/setup", "password=bbbbbbbbbbbb", { headers: { "content-type": "text/plain" } });
        assert.equal(r.status, 415);
    });
});

describe("sessions", () => {
    const protectedRoutes = [
        ["GET", "/api/status"], ["GET", "/api/settings/plaid"], ["PUT", "/api/settings/plaid"], ["GET", "/api/settings/actual"],
        ["PUT", "/api/settings/actual"], ["GET", "/api/actual/budgets"], ["PUT", "/api/settings/actual/budget"],
        ["GET", "/api/settings/sync"], ["PUT", "/api/settings/sync"], ["GET", "/api/banks"], ["POST", "/api/plaid/link-token"],
        ["POST", "/api/plaid/exchange"], ["POST", "/api/banks/x/relinked"], ["POST", "/api/banks/x/refresh"], ["POST", "/api/banks/x/reimport"], ["DELETE", "/api/banks/x"], ["GET", "/api/actual/accounts"],
        ["GET", "/api/mappings"], ["PUT", "/api/mappings"], ["POST", "/api/import"], ["GET", "/api/runs"], ["POST", "/api/check"],
    ];

    test("every API route except session/setup/login/logout requires a session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (const [method, url] of protectedRoutes) {
            const r = await ctx.call(method, url, method === "GET" ? undefined : {}, { cookie: null });
            assert.equal(r.status, 401, `${method} ${url}`);
        }
    });

    test("a tampered or expired session is rejected", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);

        const [name, value] = ctx.cookie.split("=");
        const forged = `${name}=${value.replace(/^[^.]+/, "someone-else")}`;
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: forged })).status, 401);

        ctx.advance(8 * 24 * 60 * 60 * 1000);
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });

    test("a restart ends every session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });
});

describe("settings", () => {
    test("Plaid settings: validated, and the secret is write-only and encrypted", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/plaid")).body, {
            clientId: "", hasSecret: false, countryCodes: ["US"], itemLimit: 10, redirectUri: "",
        });

        for (const [body, pattern] of [
            [{ clientId: "", secret: "s" }, /Client ID/],
            [{ clientId: "c" }, /Secret is required/],
            [{ clientId: "c", secret: "s", countryCodes: "USA" }, /two-letter/],
            [{ clientId: "c", secret: "s", itemLimit: 0 }, /-1 for unlimited/],
            [{ clientId: "c", secret: "s", redirectUri: "http://x" }, /https/],
        ]) {
            const r = await ctx.call("PUT", "/api/settings/plaid", body);
            assert.equal(r.status, 400, JSON.stringify(body));
            assert.match(r.body.error, pattern);
        }

        const r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: ["us", "ca"], itemLimit: -1 });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body, { clientId: "client-1", hasSecret: true, countryCodes: ["US", "CA"], itemLimit: -1, redirectUri: "" });
        assert.ok(!ctx.raw().includes(PLAID_SECRET), "secret is encrypted on disk");

        // An empty secret keeps the stored one.
        assert.equal((await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-2", secret: "" })).status, 200);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.deepEqual(ctx.plaid.settings.at(-1), { env: "production", clientId: "client-2", secret: PLAID_SECRET });

        // Users can't pick an environment: an env field is ignored and Plaid is always Production.
        await ctx.call("PUT", "/api/settings/plaid", { env: "sandbox", clientId: "client-3", secret: "" });
        assert.equal((await ctx.call("GET", "/api/settings/plaid")).body.env, undefined);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(ctx.plaid.settings.at(-1).env, "production");
        assert.equal((await ctx.call("GET", "/api/status")).body.testMode, false);
    });

    test("Actual settings: validated, passwords write-only, and a new server clears the budget", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "ftp://x", password: "p" })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006" })).status, 400);

        let r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", password: ACTUAL_PASSWORD, encryptionPassword: "e2e-secret" });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasPassword: true, hasEncryptionPassword: true, budgetId: "", budgetName: "" });
        assert.ok(!ctx.raw().includes(ACTUAL_PASSWORD) && !ctx.raw().includes("e2e-secret"));

        assert.deepEqual((await ctx.call("GET", "/api/actual/budgets")).body, [{ name: "Test budget", value: "g1" }]);
        assert.deepEqual(runnerCalls.at(-1).creds, { serverUrl: "http://actual:5006", password: ACTUAL_PASSWORD, encryptionPassword: "e2e-secret", budgetId: "" });

        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "nope" })).status, 400);
        r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.equal(r.body.budgetName, "Test budget");

        // Same server, no password: keeps password and budget; encryption password can be cleared.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", clearEncryptionPassword: true });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasPassword: true, hasEncryptionPassword: false, budgetId: "g1", budgetName: "Test budget" });

        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006" });
        assert.equal(r.body.budgetId, "");
    });

    test("Actual connection problems come back as readable errors", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", password: "p" });
        actualFails = true;
        try {
            const r = await ctx.call("GET", "/api/actual/budgets");
            assert.equal(r.status, 502);
            assert.match(r.body.error, /Could not connect/);
        } finally {
            actualFails = false;
        }
    });

    test("sync interval has a minimum", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/sync")).body, { intervalMinutes: 360 });
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 5 })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 1.5 })).status, 400);
        assert.deepEqual((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 60 })).body, { intervalMinutes: 60 });
    });
});

describe("banks", () => {
    test("Plaid must be set up before linking", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(r.status, 400);
        assert.match(r.body.error, /Plaid settings/);
    });

    test("link tokens: new banks request transactions; update mode reuses the bank's access token", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        let r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new", languages: ["nl-NL"] });
        assert.deepEqual(r.body, { linkToken: "link-token-1" });
        let req = ctx.plaid.calls.at(-1).req;
        assert.deepEqual(req.products, ["transactions"]);
        assert.deepEqual(req.transactions, { days_requested: 730 });
        assert.deepEqual(req.country_codes, ["US", "CA"]);
        assert.equal(req.language, "nl");
        assert.equal(req.access_token, undefined);

        const { itemId } = await linkBank(ctx);
        r = await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId });
        req = ctx.plaid.calls.at(-1).req;
        assert.equal(req.access_token, ACCESS_TOKEN);
        assert.equal(req.products, undefined);

        assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: "nope" })).status, 404);
        assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "weird" })).status, 400);
    });

    test("Plaid API errors are readable and hint at a mismatched secret", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.linkError = plaidError("INVALID_API_KEYS", "invalid secret");
        const r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(r.status, 502);
        assert.match(r.body.error, /INVALID_API_KEYS: invalid secret .*your Production secret/);
    });

    test("linking stores the bank with an encrypted token, counts the connection, and blocks duplicates", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", itemLimit: 2 });

        assert.deepEqual(await linkBank(ctx), { linked: true, itemId: "item-1", bank: "Test Bank", accounts: 2 });
        assert.ok(!ctx.raw().includes(ACCESS_TOKEN), "access token is encrypted on disk");

        const banks = (await ctx.call("GET", "/api/banks")).body;
        assert.deepEqual(banks.usage, { used: 1, limit: 2, remaining: 1, level: "ok" });
        assert.equal(banks.banks.length, 1);
        assert.deepEqual(banks.banks[0].accounts.map((a) => [a.id, a.name, a.mask, a.mappedTo]), [["acc-chk", "Plaid Checking", "1111", null], ["acc-card", "Plaid Card", "2222", null]]);

        const dup = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "public-2", institutionId: "ins_1", accountMasks: ["1111"] });
        assert.deepEqual(dup.body, { linked: false, duplicate: true, bank: "Test Bank" });
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no new Item was created");
    });

    test("Sandbox banks (tests only) don't count against the connection limit", async () => {
        const ctx = await makeApp({ plaidEnv: "sandbox" });
        await configure(ctx);
        await linkBank(ctx);
        assert.equal((await ctx.call("GET", "/api/banks")).body.usage, null);
        assert.equal((await ctx.call("GET", "/api/status")).body.testMode, true, "the UI shows its test-mode banner");
    });

    test("unlinking needs explicit confirmation, removes mappings, and still counts the connection", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });

        const refused = await ctx.call("DELETE", `/api/banks/${itemId}`, {});
        assert.equal(refused.status, 400);
        assert.match(refused.body.error, /doesn't free up a connection/);
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "remove").length, 0);

        const r = await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true });
        assert.deepEqual(r.body, { unlinked: true, warning: null });
        assert.equal(ctx.plaid.calls.find((c) => c.op === "remove").req.access_token, ACCESS_TOKEN);

        const banks = (await ctx.call("GET", "/api/banks")).body;
        assert.deepEqual(banks.banks, []);
        assert.equal(banks.usage.used, 1, "the unlinked Item still counts");
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, {});
        assert.equal((await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true })).status, 404);
    });

    test("unlinking still cleans up locally when Plaid can't remove the bank", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        ctx.plaid.removeFails = true;
        const r = await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true });
        assert.equal(r.status, 200);
        assert.match(r.body.warning, /ITEM_NOT_FOUND/);
        assert.deepEqual((await ctx.call("GET", "/api/banks")).body.banks, []);
    });
});

describe("mappings", () => {
    test("map Actual accounts to Plaid accounts, one to one", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);

        const accounts = (await ctx.call("GET", "/api/actual/accounts")).body;
        assert.deepEqual(accounts.map((a) => a.name).sort(), ["Card", "Checking"]);

        assert.equal((await ctx.call("PUT", "/api/mappings", { [checking]: "unknown" })).status, 400);
        const dup = await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-chk" });
        assert.equal(dup.status, 400);
        assert.match(dup.body.error, /only be mapped to one/);
        assert.equal((await ctx.call("PUT", "/api/mappings", [])).status, 400);

        const r = await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: null });
        assert.deepEqual(r.body, { [checking]: { plaidAccountId: "acc-chk", startDate: null } });
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].accounts[0].mappedTo, checking);
    });
});

describe("import", () => {
    test("imports into Actual, records the run, and only advances the cursor on success", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        // Checking already has history in Actual up to 2024-12-31: start its first import after that.
        await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-01-01" }, [card]: "acc-card" });

        ctx.plaid.syncPages[""] = {
            added: [tx("srv-1", "acc-chk", "2025-06-01", 12.5), tx("srv-2", "acc-card", "2025-06-02", 40), tx("srv-old", "acc-chk", "2024-01-01", 1)],
            next_cursor: "cur-1",
        };
        let r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.ok, true);
        assert.equal(r.body.trigger, "manual");
        assert.deepEqual(r.body.accounts.map((a) => [a.name, a.added, a.skipped]).sort(), [["Card", 1, 0], ["Checking", 1, 1]]);

        const imported = await actual.getTransactions(checking, "2000-01-01", "2100-01-01");
        assert.ok(imported.some((t) => t.imported_id === "srv-1" && t.amount === -1250));

        let status = (await ctx.call("GET", "/api/status")).body;
        assert.equal(status.lastRun.id, r.body.id);
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId].cursor, "cur-1");

        // Next run: the bank needs a new login. Nothing imported, cursor unchanged, flagged for relink.
        ctx.plaid.syncPages["cur-1"] = plaidError("ITEM_LOGIN_REQUIRED", "login required");
        r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors[0], /Test Bank: ITEM_LOGIN_REQUIRED/);
        const item = () => ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId];
        assert.equal(item().cursor, "cur-1");
        status = (await ctx.call("GET", "/api/status")).body;
        assert.deepEqual(status.needsRelink, [{ itemId, bank: "Test Bank" }]);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].needsRelink, true);

        // After relinking the error is cleared.
        await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.equal(item().lastError, null);

        // Actual unreachable: the Plaid data isn't lost, the cursor stays put for the next run.
        ctx.plaid.syncPages["cur-1"] = { added: [tx("srv-3", "acc-chk", "2025-06-03", 3)], next_cursor: "cur-2" };
        actualFails = true;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            actualFails = false;
        }
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors.join(), /Could not connect/);
        assert.equal(item().cursor, "cur-1");

        // And the retry picks it up.
        r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.body.ok, true);
        assert.equal(item().cursor, "cur-2");

        const runs = (await ctx.call("GET", "/api/runs")).body;
        assert.equal(runs.length, 4);
        assert.equal(runs[0].id, r.body.id, "newest first");
    });

    test("import requires setup and mappings, and only one import runs at a time", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Plaid settings/);
        await ctx.call("PUT", "/api/settings/plaid", { clientId: "c", secret: "s" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Actual settings/);
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", password: "p" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /budget/);
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Map at least one account/);

        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const first = ctx.service.importNow(ctx.db.read().users[0].id, {});
        // While the first import is still in progress, a second one is refused.
        const second = await ctx.call("POST", "/api/import", {});
        assert.equal(second.status, 409);
        assert.match(second.body.error, /already running/);
        assert.equal((await first).ok, true);
        assert.equal((await ctx.call("POST", "/api/import", {})).status, 200, "allowed again afterwards");
    });

    test("balance check compares Actual with Plaid in Actual's sign convention", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        const actualChecking = await actual.getAccountBalance(checking) / 100;
        const actualCard = await actual.getAccountBalance(card) / 100;
        ctx.plaid.accounts[0].balances.current = actualChecking; // matches
        ctx.plaid.accounts[1].balances.current = -actualCard + 5; // credit: Plaid shows the amount owed

        const rows = (await ctx.call("POST", "/api/check", {})).body;
        const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
        assert.equal(byName.Checking.match, true);
        assert.equal(byName.Card.match, false);
        assert.equal(byName.Card.diff, 5);
        assert.equal(byName.Card.bank, "Test Bank");
    });
});

describe("review fixes", () => {
    test("login throttling can't be dodged by spoofing X-Forwarded-For", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null, headers: { "x-forwarded-for": `10.0.0.${i}` } });
        }
        const r = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null, headers: { "x-forwarded-for": "10.9.9.9" } });
        assert.equal(r.status, 429);
    });

    test("choosing a different budget or server clears mappings and restarts sync", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        const state = () => ctx.db.read().data[userId].envs.production;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].cursor = "cur-9"; });

        // Re-selecting the same budget changes nothing.
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");

        // A different server: mappings are gone and the bank syncs from the start.
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006" });
        assert.deepEqual(state().mappings, {});
        assert.equal(state().items[itemId].cursor, null);
    });

    test("if loading accounts fails after linking, the bank is kept (with its token) and can be refreshed", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.accountsError = plaidError("INTERNAL_SERVER_ERROR", "try again");
        const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "p", institutionId: "ins_1", institutionName: "Test Bank", accountMasks: ["1111"] });
        assert.equal(r.status, 200);
        assert.equal(r.body.linked, true);
        assert.match(r.body.warning, /Refresh accounts/);

        let banks = (await ctx.call("GET", "/api/banks")).body;
        assert.equal(banks.usage.used, 1);
        assert.equal(banks.banks[0].bank, "Test Bank");
        assert.equal(banks.banks[0].accountsFetched, false);
        assert.match(banks.banks[0].lastError.message, /INTERNAL_SERVER_ERROR/);

        ctx.plaid.accountsError = null;
        const refreshed = await ctx.call("POST", `/api/banks/${r.body.itemId}/refresh`, {});
        assert.deepEqual(refreshed.body, { bank: "Test Bank", accounts: 2 });
        banks = (await ctx.call("GET", "/api/banks")).body;
        assert.equal(banks.banks[0].accountsFetched, true);
        assert.equal(banks.banks[0].accounts.length, 2);
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no second Item");
    });

    test("relinking clears the error and reloads the bank's accounts", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        ctx.plaid.accounts = ctx.plaid.accounts.slice(0, 1); // the card is no longer shared
        const r = await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.deepEqual(r.body, { bank: "Test Bank", accounts: 1 });
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, { [checking]: { plaidAccountId: "acc-chk", startDate: null } });
    });

    for (const [name, accountMasks] of [["null", null], ["an object", { a: 1 }], ["numbers", [1111]]]) {
        test(`exchange rejects accountMasks that are ${name}`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "p", institutionId: "ins_1", accountMasks });
            assert.equal(r.status, 400);
            assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 0);
        });
    }

    test("accounts without a mask never count as duplicates", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.accounts = [{ account_id: "acc-x", name: "No mask", mask: null, type: "depository", subtype: "checking", balances: {} }];
        await linkBank(ctx);
        const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "p2", institutionId: "ins_1", accountMasks: [null] });
        assert.equal(r.body.linked, true);
    });

    test("transactions Actual rejects are fetched again next time", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        ctx.plaid.syncPages[""] = { added: [tx("rej-1", "acc-chk", "2025-06-10", 1)], next_cursor: "cur-r" };
        wrapApi = (api) => ({ ...api, importTransactions: async () => ({ errors: [{ message: "invalid transaction" }], added: [], updated: [] }) });
        let r;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            wrapApi = (api) => api;
        }
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors.join(), /invalid transaction/);
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId].cursor, null, "cursor not advanced");
    });

    test("an import that fails unexpectedly is recorded as a failed run", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        // Simulate a corrupted stored secret: it can't be decrypted with the user's key.
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].plaid.secret = createCipher(crypto.randomBytes(32)).encrypt("x"); });
        const r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.status, 500);
        assert.match(r.body.error, /Could not decrypt/);
        const runs = (await ctx.call("GET", "/api/runs")).body;
        assert.equal(runs[0].ok, false);
        assert.match(runs[0].errors[0], /Could not decrypt/);
        assert.ok(ctx.db.read().data[userId].sync.lastRunAt, "the schedule moves on");
    });

    test("a relink whose account refresh fails keeps the bank's error", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].lastError = { code: "ITEM_LOGIN_REQUIRED", message: "login", at: "x" }; });
        ctx.plaid.accountsError = plaidError("RATE_LIMIT_EXCEEDED", "slow down");
        const r = await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.equal(r.status, 502);
        const bank = (await ctx.call("GET", "/api/banks")).body.banks[0];
        assert.equal(bank.needsRelink, true, "still flagged");
        ctx.plaid.accountsError = null;
        assert.equal((await ctx.call("POST", `/api/banks/${itemId}/relinked`, {})).status, 200);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].needsRelink, false);
    });

});

describe("password-protected credentials", () => {
    test("after a restart, credentials stay locked until the password unlocks them", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;

        await ctx.restart();
        assert.equal(ctx.keys.has(userId), false);
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, true, "the login page can say imports are paused");
        assert.equal(ctx.service.isUnlocked(userId), false);
        await assert.rejects(ctx.service.importNow(userId, { trigger: "schedule" }), (e) => e.status === 423 && /Log in to unlock/.test(e.message));

        // A wrong password doesn't unlock anything.
        assert.equal((await ctx.call("POST", "/api/login", { password: "not my password" }, { cookie: null })).status, 401);
        assert.equal(ctx.keys.has(userId), false);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        ctx.cookie = sessionCookie(ok.res);
        assert.equal(ctx.service.isUnlocked(userId), true);
        assert.equal((await ctx.call("GET", "/api/session")).body.locked, false);
        // The saved Plaid secret and bank token are readable again.
        await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: "item-1" });
        assert.equal(ctx.plaid.settings.at(-1).secret, PLAID_SECRET);
        assert.equal(ctx.plaid.calls.at(-1).req.access_token, ACCESS_TOKEN);
    });

    test("logging out keeps credentials unlocked so scheduled imports continue", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const userId = ctx.db.read().users[0].id;
        await ctx.call("POST", "/api/logout");
        assert.equal(ctx.service.isUnlocked(userId), true);
    });

    test("nothing in the database can decrypt the saved credentials without the password", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const raw = ctx.raw();
        for (const secret of [PLAID_SECRET, ACTUAL_PASSWORD, ACCESS_TOKEN, "correct horse battery"]) {
            assert.ok(!raw.includes(secret), secret);
        }
    });

    test("parallel login guesses can't get past the limit", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
            ctx.call("POST", "/api/login", { password: `wrong guess ${i}` }, { cookie: null })));
        const statuses = results.map((r) => r.status);
        assert.ok(statuses.filter((s) => s === 401).length <= 5, statuses.join(","));
        assert.ok(statuses.includes(429));
    });

    test("setup refuses before deriving keys once an account exists", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const started = Date.now();
        const r = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(r.status, 409);
        assert.ok(Date.now() - started < 50, "no key derivation");
    });

    test("the paused-imports notice only shows when imports are set up", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, false);
    });

    test("an account from an older build gets a clear message instead of an error", async () => {
        const ctx = await makeApp();
        await ctx.db.update((d) => { d.users.push({ id: "old", passwordHash: "scrypt$x", createdAt: "2025-01-01" }); });
        const r = await ctx.call("POST", "/api/login", { password: "whatever password" });
        assert.equal(r.status, 409);
        assert.match(r.body.error, /older version.*db\.json/);
    });

});

describe("start dates", () => {
    test("each Actual account's newest transaction suggests its start date", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        // Give the card account a known newest transaction.
        await actual.importTransactions(card, [{ date: "2025-03-14", amount: -100, payee_name: "Existing", imported_id: "manual-card-1" }]);
        const accounts = (await ctx.call("GET", "/api/actual/accounts")).body;
        const cardRow = accounts.find((a) => a.id === card);
        assert.ok(cardRow.lastTransactionDate >= "2025-03-14");
        const next = new Date(Date.parse(`${cardRow.lastTransactionDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        assert.equal(cardRow.suggestedStartDate, next, "the day after the newest transaction");
    });

    test("every import skips new transactions before each account's start date", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", {
            [checking]: { plaidAccountId: "acc-chk", startDate: "2025-06-01" },
            [card]: { plaidAccountId: "acc-card", startDate: null },
        });

        // First sync: Plaid has only recent history ready (INITIAL_UPDATE_COMPLETE).
        ctx.plaid.syncPages[""] = {
            added: [
                tx("sd-chk-new", "acc-chk", "2025-06-15", 1), tx("sd-chk-old", "acc-chk", "2025-04-01", 2),
                tx("sd-card-old", "acc-card", "2025-04-01", 3),
            ],
            next_cursor: "sd-1",
            transactions_update_status: "INITIAL_UPDATE_COMPLETE",
        };
        let run = (await ctx.call("POST", "/api/import", {})).body;
        const by = (r) => Object.fromEntries(r.accounts.map((a) => [a.name, [a.added, a.skipped]]));
        assert.deepEqual(by(run), { Checking: [1, 1], Card: [1, 0] }, "each account uses its own start date; none means all history");

        // Hours later Plaid delivers the older history, plus a new transaction. Old history must still be skipped.
        ctx.plaid.syncPages["sd-1"] = {
            added: [tx("sd-chk-hist", "acc-chk", "2025-03-02", 4), tx("sd-chk-newer", "acc-chk", "2025-06-20", 5)],
            next_cursor: "sd-2",
        };
        run = (await ctx.call("POST", "/api/import", {})).body;
        assert.deepEqual(by(run).Checking, [1, 1]);

        const ids = (await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).map((t) => t.imported_id);
        assert.ok(ids.includes("sd-chk-new") && ids.includes("sd-chk-newer"));
        assert.ok(!ids.includes("sd-chk-old") && !ids.includes("sd-chk-hist"), "nothing before the start date, on any import");
    });

    for (const [name, startDate] of [["not a date", "06/01/2025"], ["an impossible date", "2025-02-30"], ["a number", 20250601]]) {
        test(`a start date that's ${name} is rejected`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            await linkBank(ctx);
            const r = await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate } });
            assert.equal(r.status, 400);
            assert.match(r.body.error, /real dates/);
        });
    }

    test("linking always asks Plaid for the most history; start dates trim it", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.deepEqual(ctx.plaid.calls.at(-1).req.transactions, { days_requested: 730 });
    });
});

describe("re-import history", () => {
    test("brings back transactions deleted in Actual without duplicating the rest, and keeps mappings", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-05-01" } });
        const history = [tx("ri-1", "acc-chk", "2025-05-10", 1), tx("ri-2", "acc-chk", "2025-05-11", 2), tx("ri-old", "acc-chk", "2025-04-01", 3)];
        ctx.plaid.syncPages[""] = { added: history, next_cursor: "ri-c1" };
        await ctx.call("POST", "/api/import", {});

        const mine = async () => (await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).filter((t) => t.imported_id?.startsWith("ri-"));
        // The user clears a transaction in Actual.
        await actual.deleteTransaction((await mine()).find((t) => t.imported_id === "ri-1").id);
        assert.deepEqual((await mine()).map((t) => t.imported_id), ["ri-2"]);

        const r = await ctx.call("POST", `/api/banks/${itemId}/reimport`, {});
        assert.deepEqual(r.body, { reset: true });
        const userId = ctx.db.read().users[0].id;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].imported, false, "Account mapping shows the start date again");

        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.equal(run.ok, true, run.errors.join("; "));
        assert.deepEqual((await mine()).map((t) => t.imported_id).sort(), ["ri-1", "ri-2"], "deleted one back, no duplicates, start date applied again");
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-05-01" } });
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no new connection");
    });

    test("refuses unknown banks and imports in progress", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        assert.equal((await ctx.call("POST", "/api/banks/nope/reimport", {})).status, 404);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const running = ctx.service.importNow(ctx.db.read().users[0].id, {});
        assert.equal((await ctx.call("POST", `/api/banks/${itemId}/reimport`, {})).status, 409);
        await running;
    });
});

describe("review fixes (2)", () => {
    test("an import that was running can't undo Re-import history", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].cursor = "rf-old"; });
        ctx.plaid.syncPages["rf-old"] = { added: [tx("rf-1", "acc-chk", "2025-06-01", 1)], next_cursor: "rf-new" };

        // The import is in flight when the bank's sync position is reset.
        const running = ctx.service.importNow(userId, {});
        // What Re-import history does (it refuses while an import runs, so simulate one that slipped in).
        await ctx.db.update((d) => {
            const item = d.data[userId].envs.production.items[itemId];
            item.cursor = null;
            item.resets = (item.resets ?? 0) + 1;
        });
        await running;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null, "the reset wins");
    });

    test("a reset during a bank's first import isn't lost, even though the position was empty before too", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        ctx.plaid.syncPages[""] = { added: [tx("fr-1", "acc-chk", "2025-06-01", 1)], next_cursor: "fr-next" };

        const running = ctx.service.importNow(userId, {});
        // Like a budget switch that slipped in during the import: position emptied, reset counted.
        await ctx.db.update((d) => {
            const item = d.data[userId].envs.production.items[itemId];
            item.cursor = null;
            item.resets = (item.resets ?? 0) + 1;
        });
        await running;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null, "the reset wins");
    });

    test("changing the budget or server is refused while an import runs", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const running = ctx.service.importNow(ctx.db.read().users[0].id, {});
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 409);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006" })).status, 409);
        await running;
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 200, "fine afterwards");
    });

    for (const id of ["__proto__", "constructor", "toString"]) {
        test(`a bank id of "${id}" is treated as unknown`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            for (const [method, url] of [["POST", `/api/banks/${id}/reimport`], ["POST", `/api/banks/${id}/refresh`], ["DELETE", `/api/banks/${id}`]]) {
                const r = await ctx.call(method, url, method === "DELETE" ? { confirmNoRefund: true } : {});
                assert.equal(r.status, 404, `${method} ${url}`);
            }
            assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: id })).status, 404);
            assert.equal({}.cursor, undefined, "Object.prototype untouched");
        });
    }

    test("mappings with odd Actual account ids are rejected", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const r = await ctx.call("PUT", "/api/mappings", JSON.parse('{"__proto__": "acc-chk"}'));
        assert.equal(r.status, 400);
    });
});

describe("bank accounts mapped to closed or deleted Actual accounts", () => {
    let closedCount = 0;
    /** A closed Actual account. Actual deletes an empty account on close, so it gets a zero-sum pair first. */
    async function closedAccount(name) {
        const id = await actual.createAccount({ name: `${name} ${++closedCount}`, offbudget: false }, 0);
        await actual.importTransactions(id, [
            { date: "2025-01-01", amount: 500, imported_id: `seed-${id}-1` },
            { date: "2025-01-02", amount: -500, imported_id: `seed-${id}-2` },
        ]);
        await actual.closeAccount(id);
        return id;
    }
    const idsIn = async (account) => (await actual.getTransactions(account, "2000-01-01", "2100-01-01")).map((t) => t.imported_id);
    const itemOf = (ctx) => ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items["item-1"];

    async function setUp(prefix) {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const oldCard = await closedAccount("Old Card");
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [oldCard]: "acc-card" });
        // The bank's full history; later syncs only bring what's new.
        ctx.plaid.syncPages[""] = {
            added: [tx(`${prefix}-chk-1`, "acc-chk", "2025-06-01", 1), tx(`${prefix}-card-1`, "acc-card", "2025-06-02", 2), tx(`${prefix}-card-old`, "acc-card", "2025-01-15", 3)],
            next_cursor: `${prefix}-1`,
        };
        return { ctx, oldCard };
    }

    test("the bank moves on, its other accounts import normally, and the bank's old error clears", async () => {
        const { ctx } = await setUp("sk");
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items["item-1"].lastError = { code: "INSTITUTION_DOWN", message: "down", at: "x" }; });

        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.deepEqual(run.accounts.map((a) => [a.name, a.added]), [["Checking", 1]]);
        assert.match(run.notes.join(" "), /Skipped Plaid Card: its Actual account "Old Card \d+" is closed/);
        assert.equal(itemOf(ctx).cursor, "sk-1", "the bank moved on");
        assert.equal(itemOf(ctx).lastError, null, "old error cleared");
        assert.deepEqual(itemOf(ctx).skipped, { "acc-card": true });
    });

    test("its other accounts aren't re-processed: a transaction deleted from one doesn't come back", async () => {
        const { ctx } = await setUp("np");
        await ctx.call("POST", "/api/import", {});
        await actual.deleteTransaction((await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).find((t) => t.imported_id === "np-chk-1").id);
        ctx.plaid.syncPages["np-1"] = { next_cursor: "np-2" };
        await ctx.call("POST", "/api/import", {});
        await ctx.call("POST", "/api/import", {});
        assert.ok(!(await idsIn(checking)).includes("np-chk-1"));
    });

    test("pointed at an open account, the skipped bank account's history is caught up into it alone", async () => {
        const { ctx } = await setUp("rm");
        await ctx.call("POST", "/api/import", {});
        // Something deleted from Checking meanwhile must stay deleted.
        await actual.deleteTransaction((await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).find((t) => t.imported_id === "rm-chk-1").id);

        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: { plaidAccountId: "acc-card", startDate: "2025-03-01" } });
        assert.deepEqual(itemOf(ctx).replay, { "acc-card": true });
        assert.deepEqual(itemOf(ctx).skipped, {});

        ctx.plaid.syncPages["rm-1"] = { added: [tx("rm-card-2", "acc-card", "2025-06-20", 4)], next_cursor: "rm-2" };
        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.equal(run.ok, true, run.errors.join("; "));
        const cardIds = await idsIn(card);
        assert.ok(cardIds.includes("rm-card-1") && cardIds.includes("rm-card-2"), "caught up plus the new one");
        assert.ok(!cardIds.includes("rm-card-old"), "the catch-up respects the start date");
        assert.ok(!(await idsIn(checking)).includes("rm-chk-1"), "Checking wasn't re-processed");
        assert.deepEqual(itemOf(ctx).replay, {}, "caught up once");
        assert.equal(itemOf(ctx).cursor, "rm-2");
    });

    test("reopening the Actual account catches it up too, on the import after it's noticed", async () => {
        const { ctx, oldCard } = await setUp("ro");
        await ctx.call("POST", "/api/import", {});
        await actual.reopenAccount(oldCard);

        ctx.plaid.syncPages["ro-1"] = { next_cursor: "ro-2" };
        await ctx.call("POST", "/api/import", {});
        assert.deepEqual(itemOf(ctx).replay, { "acc-card": true }, "noticed the account is open again");

        ctx.plaid.syncPages["ro-2"] = { next_cursor: "ro-3" };
        await ctx.call("POST", "/api/import", {});
        const ids = await idsIn(oldCard);
        assert.ok(ids.includes("ro-card-1") && ids.includes("ro-card-old"), "history caught up (no start date: all of it)");
        assert.deepEqual(itemOf(ctx).replay, {});
    });

    test("set to Not imported, the skipped bank account is forgotten", async () => {
        const { ctx } = await setUp("ni");
        await ctx.call("POST", "/api/import", {});
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        assert.deepEqual(itemOf(ctx).skipped, {});
        assert.deepEqual(itemOf(ctx).replay ?? {}, {});
    });

    test("Re-import history clears pending catch-ups, since it re-imports everything", async () => {
        const { ctx } = await setUp("rh");
        await ctx.call("POST", "/api/import", {});
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        assert.deepEqual(itemOf(ctx).replay, { "acc-card": true });
        await ctx.call("POST", "/api/banks/item-1/reimport", {});
        assert.equal(itemOf(ctx).replay, undefined);
        assert.equal(itemOf(ctx).skipped, undefined);
        assert.equal(itemOf(ctx).cursor, null);
    });

    test("a mapping to a deleted Actual account is skipped the same way", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", "deleted-acct-id": "acc-card" });
        ctx.plaid.syncPages[""] = { added: [tx("da-chk-1", "acc-chk", "2025-06-01", 1), tx("da-card-1", "acc-card", "2025-06-01", 2)], next_cursor: "da-1" };
        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.match(run.notes.join(" "), /Skipped Plaid Card: its Actual account was deleted/);
        assert.deepEqual(itemOf(ctx).skipped, { "acc-card": true });
        assert.equal(itemOf(ctx).cursor, "da-1");
    });

    test("the accounts list includes closed accounts, so their mappings can be shown and removed", async () => {
        const { ctx, oldCard } = await setUp("ls");
        const listed = (await ctx.call("GET", "/api/actual/accounts")).body.find((a) => a.id === oldCard);
        assert.equal(listed.closed, true);
    });
});
