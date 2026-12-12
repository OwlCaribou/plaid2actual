import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createActualRunner, ActualError } from "../src/actual.js";

/** A fake @actual-app/api that records calls and detects overlapping use. */
function fakeApi({ initFails = false, downloadFails = false } = {}) {
    const calls = [];
    let open = 0;
    let overlapped = false;
    const step = (name) => async (...args) => {
        calls.push([name, ...args]);
        await new Promise((r) => setTimeout(r, 2));
    };
    return {
        calls,
        get overlapped() {
            return overlapped;
        },
        async init(cfg) {
            if (open++ > 0) overlapped = true;
            calls.push(["init", cfg]);
            if (initFails) {
                open--;
                throw new Error("ECONNREFUSED");
            }
        },
        downloadBudget: async (...args) => {
            calls.push(["downloadBudget", ...args]);
            if (downloadFails === "missing") throw Object.assign(new Error('Budget "g1" not found.'), { code: "budget-not-found" });
            if (downloadFails) throw new Error("budget not found");
        },
        getBudgets: async () => [{ name: "B", groupId: "g1" }, { name: "B", groupId: "g1", state: "remote" }],
        sync: step("sync"),
        async shutdown() {
            open--;
            calls.push(["shutdown"]);
        },
    };
}

const dataRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "p2a-runner-"));
const creds = { serverUrl: "http://actual:5006", apiKey: "key", encryptionPassword: "", budgetId: "g1" };

test("withBudget opens the budget, runs the work, syncs and shuts down", async () => {
    const api = fakeApi();
    const runner = createActualRunner({ dataRoot: dataRoot(), api });
    const result = await runner.withBudget("u1", creds, async () => "done");
    assert.equal(result, "done");
    assert.deepEqual(api.calls.map((c) => c[0]), ["init", "downloadBudget", "sync", "shutdown"]);
    assert.equal(api.calls[0][1].serverURL, "http://actual:5006");
    assert.match(api.calls[0][1].dataDir, /u1$/, "one cache folder per user");
    assert.deepEqual(api.calls[1], ["downloadBudget", "g1", undefined]);
});

test("the API key is the only credential sent to Actual", async () => {
    const api = fakeApi();
    const runner = createActualRunner({ dataRoot: dataRoot(), api });
    await runner.withBudget("u1", creds, async () => {});
    const init = api.calls[0][1];
    assert.equal(init.sessionToken, "key");
    assert.equal(init.password, undefined);
    assert.equal(init.serverURL, "http://actual:5006");
});

test("the encryption password is passed when set", async () => {
    const api = fakeApi();
    await createActualRunner({ dataRoot: dataRoot(), api }).withBudget("u1", { ...creds, encryptionPassword: "e2e" }, async () => {});
    assert.deepEqual(api.calls[1], ["downloadBudget", "g1", { password: "e2e" }]);
});

test("concurrent work from different users never overlaps", async () => {
    const api = fakeApi();
    const runner = createActualRunner({ dataRoot: dataRoot(), api });
    await Promise.all([
        runner.withBudget("u1", creds, async () => new Promise((r) => setTimeout(r, 10))),
        runner.listBudgets("u2", creds),
        runner.withBudget("u3", creds, async () => {}),
    ]);
    assert.equal(api.overlapped, false);
    assert.equal(api.calls.filter((c) => c[0] === "init").length, 3);
});

test("failures shut down cleanly, don't sync, and don't block the queue", async () => {
    const api = fakeApi();
    const runner = createActualRunner({ dataRoot: dataRoot(), api });
    await assert.rejects(runner.withBudget("u1", creds, async () => { throw new Error("work failed"); }), /work failed/);
    assert.deepEqual(api.calls.map((c) => c[0]), ["init", "downloadBudget", "shutdown"]);
    assert.equal(await runner.withBudget("u1", creds, async () => "next"), "next");
});

test("connection and budget problems are ActualErrors", async () => {
    await assert.rejects(
        createActualRunner({ dataRoot: dataRoot(), api: fakeApi({ initFails: true }) }).listBudgets("u1", creds),
        (e) => e instanceof ActualError && /Could not connect to the Actual server: ECONNREFUSED/.test(e.message)
    );
    const api = fakeApi({ downloadFails: true });
    await assert.rejects(
        createActualRunner({ dataRoot: dataRoot(), api }).withBudget("u1", creds, async () => {}),
        (e) => e instanceof ActualError && /Could not open the Actual budget/.test(e.message)
    );
    assert.equal(api.calls.at(-1)[0], "shutdown");
});

test("a budget that was deleted from the server gets a message that says what to do", async () => {
    await assert.rejects(
        createActualRunner({ dataRoot: dataRoot(), api: fakeApi({ downloadFails: "missing" }) }).withBudget("u1", creds, async () => {}),
        (e) => e instanceof ActualError && /wasn't found on the server.*choose the new budget on Actual settings.*check the API key/.test(e.message)
    );
});

test("listBudgets returns each budget once", async () => {
    const budgets = await createActualRunner({ dataRoot: dataRoot(), api: fakeApi() }).listBudgets("u1", creds);
    assert.deepEqual(budgets, [{ name: "B", value: "g1" }]);
});

test("Actual's local data is deleted after every session and at startup", async () => {
    const root = dataRoot();
    fs.mkdirSync(path.join(root, "leftover"), { recursive: true });
    fs.writeFileSync(path.join(root, "leftover", "global-store.json"), "{\"user-token\":\"t\"}");
    const runner = createActualRunner({ dataRoot: root, api: fakeApi() });
    assert.equal(fs.existsSync(path.join(root, "leftover")), false, "crash leftovers removed");

    let seenDir;
    await runner.withBudget("u1", creds, async () => {
        seenDir = path.join(root, "u1");
        assert.equal(fs.existsSync(seenDir), true, "exists during the session");
        fs.writeFileSync(path.join(seenDir, "db.sqlite"), "budget");
    });
    assert.equal(fs.existsSync(seenDir), false, "gone afterwards");

    await assert.rejects(runner.withBudget("u1", creds, async () => { throw new Error("boom"); }));
    assert.equal(fs.existsSync(seenDir), false, "gone after a failure too");
});
