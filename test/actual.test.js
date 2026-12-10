import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actual from "@actual-app/api";
import { applyPlaidChanges, mapTransaction, budgetChoices } from "../actual.js";

/** Plaid-shaped transaction for Plaid account "pa1". Plaid amounts are positive for money out. */
const T = (id, date, amount, extra = {}) => ({
    transaction_id: id,
    account_id: "pa1",
    date,
    amount,
    name: `RAW ${id}`,
    merchant_name: `Merchant ${id}`,
    pending: false,
    pending_transaction_id: null,
    ...extra,
});
const changes = ({ added = [], modified = [], removed = [] }) => ({ added, modified, removed });

// --- mapTransaction (pure) --------------------------------------------------

test("mapTransaction converts Plaid amounts to Actual's signed integer cents", () => {
    assert.equal(mapTransaction("a", "Bank", T("t", "2025-01-01", 12.34)).amount, -1234);
    assert.equal(mapTransaction("a", "Bank", T("t", "2025-01-01", -1000)).amount, 100000);
    assert.equal(mapTransaction("a", "Bank", T("t", "2025-01-01", 0.1 + 0.2)).amount, -30);
});

test("mapTransaction uses the merchant name as payee and keeps the raw name as imported payee", () => {
    const m = mapTransaction("acct", "Bank", T("t1", "2025-01-02", 5, { pending: true }));
    assert.deepEqual(m, {
        account: "acct",
        date: "2025-01-02",
        amount: -500,
        imported_id: "t1",
        cleared: false,
        payee_name: "Merchant t1",
        imported_payee: "RAW t1",
    });
    assert.equal(mapTransaction("acct", "Bank", T("t2", "2025-01-02", 5, { merchant_name: null })).payee_name, "RAW t2");
});

test("mapTransaction parses ABN AMRO SEPA descriptions", () => {
    const name = "SEPA Overboeking IBAN: NL00ABNA0123456789 BIC: ABNANL2A Naam: J Jansen Omschrijving: Rent May Kenmerk: 123";
    const m = mapTransaction("acct", "ABN AMRO", T("t", "2025-01-01", 900, { name }));
    assert.equal(m.payee_name, "J Jansen");
    assert.equal(m.notes, "Rent May");
});

test("budgetChoices lists each server budget once, by name", () => {
    assert.deepEqual(
        budgetChoices([
            { name: "Personal", id: "local-1", groupId: "g1" }, // local copy of a synced budget
            { name: "Personal", cloudFileId: "f1", groupId: "g1", state: "remote" },
            { name: "Business", cloudFileId: "f2", groupId: "g2", state: "remote" },
            { name: "Offline only", id: "local-2" }, // never synced: no sync id, can't be downloaded
        ]),
        [{ name: "Business", value: "g2" }, { name: "Personal", value: "g1" }]
    );
    assert.deepEqual(budgetChoices([]), []);
});

// --- applyPlaidChanges against a real (local, throwaway) Actual budget ------

let dataDir;
let acct;
let category;

const all = async () =>
    (await actual.getTransactions(acct, "2000-01-01", "2100-01-01")).sort((a, b) => a.imported_id.localeCompare(b.imported_id));
const byImportedId = async (id) => (await all()).find((t) => t.imported_id === id);

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid2actual-test-"));
    await actual.init({ dataDir, verbose: false });
    // runImport creates a local budget and keeps it loaded for the callback only, so build it here
    // and then reopen it for the tests.
    let budgetId;
    await actual.runImport("plaid2actual-test", async () => {
        acct = await actual.createAccount({ name: "Checking", offbudget: false }, 0);
        const group = await actual.createCategoryGroup({ name: "Group" });
        category = await actual.createCategory({ name: "Food", group_id: group });
        budgetId = (await actual.getBudgets()).find((b) => b.name === "plaid2actual-test")?.id;
    });
    await actual.loadBudget(budgetId);
});

after(async () => {
    await actual.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

test("imports new transactions, honouring --since", async () => {
    const result = await applyPlaidChanges(actual, acct, "Bank", changes({
        added: [T("t1", "2025-06-01", 12.34), T("t2", "2025-06-02", -1000), T("old", "2024-01-01", 1)],
    }), { since: "2025-01-01" });

    assert.equal(result.added, 2);
    assert.equal(result.skippedBeforeSince, 1);
    assert.deepEqual((await all()).map((t) => [t.imported_id, t.amount, t.cleared]), [["t1", -1234, true], ["t2", 100000, true]]);
});

test("re-importing the same transaction doesn't duplicate it", async () => {
    const result = await applyPlaidChanges(actual, acct, "Bank", changes({ added: [T("t1", "2025-06-01", 12.34)] }));
    assert.equal(result.added, 0);
    assert.equal((await all()).filter((t) => t.imported_id === "t1").length, 1);
});

test("pending → posted updates the existing transaction and keeps the user's category", async () => {
    await applyPlaidChanges(actual, acct, "Bank", changes({ added: [T("p3", "2025-06-03", 5.5, { pending: true })] }));
    const pending = await byImportedId("p3");
    assert.equal(pending.cleared, false);
    await actual.updateTransaction(pending.id, { category });

    // Plaid sends the posted transaction (new id, final amount incl. tip) and removes the pending one.
    const result = await applyPlaidChanges(actual, acct, "Bank", changes({
        added: [T("t3", "2025-06-04", 6.6, { pending_transaction_id: "p3" })],
        removed: [{ transaction_id: "p3", account_id: "pa1" }],
    }));

    assert.equal(await byImportedId("p3"), undefined);
    const posted = await byImportedId("t3");
    assert.equal(posted.id, pending.id, "same Actual transaction");
    assert.equal(posted.category, category);
    assert.equal(posted.amount, -660);
    assert.equal(posted.date, "2025-06-04");
    assert.equal(posted.cleared, true);
    assert.deepEqual([result.added, result.updated, result.removed], [0, 1, 0]);
});

test("modified transactions are updated in place", async () => {
    const before = await byImportedId("t1");
    const result = await applyPlaidChanges(actual, acct, "Bank", changes({ modified: [T("t1", "2025-06-05", 13)] }));
    const after = await byImportedId("t1");
    assert.equal(after.id, before.id);
    assert.equal(after.amount, -1300);
    assert.equal(after.date, "2025-06-05");
    assert.equal(result.updated, 1);
});

test("a modified transaction we never imported is imported", async () => {
    await applyPlaidChanges(actual, acct, "Bank", changes({ modified: [T("t4", "2025-06-06", 1)] }));
    assert.equal((await byImportedId("t4")).amount, -100);
});

test("removed transactions are deleted; unknown removals are ignored", async () => {
    const result = await applyPlaidChanges(actual, acct, "Bank", changes({
        removed: [{ transaction_id: "t2", account_id: "pa1" }, { transaction_id: "never-seen", account_id: "pa1" }],
    }));
    assert.equal(result.removed, 1);
    assert.equal(await byImportedId("t2"), undefined);
    assert.deepEqual((await all()).map((t) => t.imported_id), ["t1", "t3", "t4"]);
});
