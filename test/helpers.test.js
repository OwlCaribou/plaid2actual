import { test } from "node:test";
import assert from "node:assert/strict";
import { mappingsByItem, changesForAccount, plaidBalanceForActual, itemUsage, linkLanguage } from "../helpers.js";

test("mappingsByItem groups mapped Actual accounts by bank login and skips unlinked accounts", () => {
    const groups = mappingsByItem({
        accounts: { p1: { itemId: "i1" }, p2: { itemId: "i1" }, p3: { itemId: "i2" } },
        mappings: { a1: { plaidAccountId: "p1" }, a2: { plaidAccountId: "p2" }, a3: { plaidAccountId: "p3" }, a4: { plaidAccountId: "gone" } },
    });
    assert.deepEqual([...groups.keys()], ["i1", "i2"]);
    assert.deepEqual(groups.get("i1"), [{ actualId: "a1", plaidAccountId: "p1" }, { actualId: "a2", plaidAccountId: "p2" }]);
    assert.equal(mappingsByItem({ accounts: {}, mappings: {} }).size, 0);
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

for (const [used, limit, expected] of [
    [0, 10, { remaining: 10, level: "ok" }],
    [7, 10, { remaining: 3, level: "ok" }],
    [8, 10, { remaining: 2, level: "low" }],
    [9, 10, { remaining: 1, level: "low" }],
    [10, 10, { remaining: 0, level: "full" }],
    [12, 10, { remaining: 0, level: "full" }],
    [0, 1, { remaining: 1, level: "ok" }],
    [1, 1, { remaining: 0, level: "full" }],
    [500, -1, { remaining: null, level: "ok" }],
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
