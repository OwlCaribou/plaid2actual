import { test } from "node:test";
import assert from "node:assert/strict";
import { groupAccountsByItem, changesForAccount, plaidBalanceForActual, linkedItems, createdItemIds, itemUsage, linkLanguage, dockerCommand } from "../cli.js";

const syncEntry = (itemId, plaidId, name) => ({
    actualName: name,
    plaidItemId: itemId,
    plaidToken: `token-${itemId}`,
    plaidBankName: `Bank ${itemId}`,
    plaidAccount: { account_id: plaidId },
});

test("groupAccountsByItem groups Actual accounts sharing a bank login", () => {
    const items = groupAccountsByItem({
        act1: syncEntry("item1", "p1", "Checking"),
        act2: syncEntry("item1", "p2", "Savings"),
        act3: syncEntry("item2", "p3", "Card"),
    });
    assert.equal(items.size, 2);
    assert.equal(items.get("item1").token, "token-item1");
    assert.deepEqual(items.get("item1").accounts.map((a) => a.actualId), ["act1", "act2"]);
    assert.deepEqual(items.get("item2").accounts.map((a) => a.actualName), ["Card"]);
});

test("changesForAccount keeps only that account's changes", () => {
    const updates = {
        added: [{ transaction_id: "a1", account_id: "p1" }, { transaction_id: "a2", account_id: "p2" }],
        modified: [{ transaction_id: "m1", account_id: "p2" }],
        removed: [{ transaction_id: "r1", account_id: "p1" }],
    };
    assert.deepEqual(changesForAccount(updates, "p1"), {
        added: [{ transaction_id: "a1", account_id: "p1" }],
        modified: [],
        removed: [{ transaction_id: "r1", account_id: "p1" }],
    });
});

for (const [type, current, expected] of [
    ["depository", 1234.56, 1234.56],
    ["credit", 500, -500],
    ["loan", 10000, -10000],
    ["depository", null, null],
]) {
    test(`plaidBalanceForActual: ${type} ${current} → ${expected}`, () => {
        assert.equal(plaidBalanceForActual({ type, balances: { current } }), expected);
    });
}

test("plaidBalanceForActual handles a missing account", () => {
    assert.equal(plaidBalanceForActual(undefined), null);
});

test("linkedItems lists each bank login once with its accounts", () => {
    const acct = (itemId, name, mask) => ({ plaidItemId: itemId, plaidToken: `t-${itemId}`, plaidBankName: `Bank ${itemId}`, account: { name, mask } });
    const items = linkedItems({ x: acct("i1", "Checking", "1111"), y: acct("i1", "Savings", "2222"), z: acct("i2", "Card", "3333") });
    assert.equal(items.size, 2);
    assert.deepEqual(items.get("i1"), { token: "t-i1", bank: "Bank i1", names: ["Checking (1111)", "Savings (2222)"] });
    assert.equal(linkedItems(undefined).size, 0);
});

test("createdItemIds counts every recorded Item once, across users", () => {
    const ids = createdItemIds([
        { itemsCreated: ["i1", "i2"] }, // user A (i2 may since have been unlinked; it still counts)
        { itemsCreated: ["i3", "i1"] }, // user B, with a duplicate id
        {}, // unreadable / empty store
    ]);
    assert.deepEqual([...ids].sort(), ["i1", "i2", "i3"]);
});

for (const [used, limit, expected] of [
    [0, 10, { remaining: 10, level: "ok" }],
    [7, 10, { remaining: 3, level: "ok" }],
    [8, 10, { remaining: 2, level: "low" }],
    [9, 10, { remaining: 1, level: "low" }],
    [10, 10, { remaining: 0, level: "full" }],
    [12, 10, { remaining: 0, level: "full" }],
    [0, 1, { remaining: 1, level: "ok" }],
    [1, 1, { remaining: 0, level: "full" }],
    [500, -1, { remaining: Infinity, level: "ok" }],
]) {
    test(`itemUsage: ${used} used of ${limit} → ${expected.level}`, () => {
        assert.deepEqual(itemUsage(used, limit), { used, limit, ...expected });
    });
}

for (const [input, expected] of [
    [["nl-NL", "en-US"], "nl"],
    [["en-US"], "en"],
    [["fr-CA"], "fr"],
    [["ja-JP", "de-DE"], "de"],
    [["ja-JP"], "en"],
    [["nb-NO"], "nb"],
    [["no"], "nb"],
    [["nn-NO"], "nb"],
    ["es_MX", "es"],
    [[], "en"],
    [undefined, "en"],
    [[42, null], "en"],
]) {
    test(`linkLanguage(${JSON.stringify(input)}) → ${expected}`, () => {
        assert.equal(linkLanguage(input), expected);
    });
}

test("dockerCommand publishes the Link page port only for setup and relink", () => {
    assert.equal(dockerCommand("setup"), "docker compose run --rm --service-ports plaid2actual setup");
    assert.equal(dockerCommand("relink"), "docker compose run --rm --service-ports plaid2actual relink");
    assert.equal(dockerCommand("ls"), "docker compose run --rm plaid2actual ls");
});
