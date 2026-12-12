import { test } from "node:test";
import assert from "node:assert/strict";
import { mappingsByItem, changesForAccount, plaidBalanceForActual, itemUsage, linkLanguage } from "../src/helpers.js";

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

test("findDuplicateItem refuses anything that may be an already linked login", async () => {
    const { findDuplicateItem } = await import("../src/helpers.js");
    const state = {
        items: { a: { institutionId: "ins_1", accountsFetched: true }, b: { institutionId: "ins_2", accountsFetched: false } },
        accounts: {
            x: { itemId: "a", name: "Checking", mask: "1111" },
            y: { itemId: "a", name: "Card", mask: null },
        },
    };
    const cases = [
        // [institution, accounts Link reports, expected]
        ["ins_9", [{ name: "Checking", mask: "1111" }], null],
        ["ins_1", [{ name: "Checking", mask: "1111" }], { itemId: "a", reason: "same-account", account: "Checking", previously: false }],
        ["ins_1", [{ name: "Renamed", mask: "1111" }], { itemId: "a", reason: "same-account", account: "Checking", previously: false }],
        ["ins_1", [{ name: "Checking", mask: "2222" }], null], // same name, different mask: a different account
        ["ins_1", [{ name: " CARD ", mask: "3333" }], { itemId: "a", reason: "same-account", account: "Card", previously: false }], // stored mask is null: names compared
        ["ins_1", [{ name: "Checking", mask: null }], { itemId: "a", reason: "same-account", account: "Checking", previously: false }],
        ["ins_1", [{ name: "Savings", mask: "9999" }], null],
        ["ins_1", [{ name: "", mask: "  " }], { itemId: "a", reason: "unverifiable" }],
        ["ins_1", [], { itemId: "a", reason: "unverifiable" }],
        ["ins_2", [{ name: "Anything", mask: "5555" }], { itemId: "b", reason: "accounts-unknown" }],
    ];
    for (const [institutionId, accounts, expected] of cases) {
        assert.deepEqual(findDuplicateItem(state, institutionId, accounts), expected, JSON.stringify([institutionId, accounts]));
    }

    // Stored accounts that can't be identified make any other login at that bank unverifiable.
    const blind = { items: { a: { institutionId: "ins_1" } }, accounts: { x: { itemId: "a", name: null, mask: null } } };
    assert.deepEqual(findDuplicateItem(blind, "ins_1", [{ name: "Savings", mask: "9999" }]), { itemId: "a", reason: "unverifiable" });
    // Accounts a login shared before (Relink can stop sharing one) are still recognized.
    const relinked = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "Checking", mask: "1111" }, { name: "Savings", mask: "4444" }] } }, accounts: { x: { itemId: "a", name: "Checking", mask: "1111" } } };
    assert.deepEqual(findDuplicateItem(relinked, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "Savings", previously: true });
    const noneNow = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "Savings", mask: "4444" }] } }, accounts: {} };
    assert.deepEqual(findDuplicateItem(noneNow, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "Savings", previously: true });
    // The account that matched is named, and whether the login still shares it.
    assert.deepEqual(findDuplicateItem(relinked, "ins_1", [{ name: "Checking", mask: "1111" }]), { itemId: "a", reason: "same-account", account: "Checking", previously: false });
    // A login sharing no accounts now still can't be compared with, whatever it shared before.
    const sharedBefore = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "Checking", mask: "1111" }] } }, accounts: {} };
    assert.deepEqual(findDuplicateItem(sharedBefore, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "no-accounts" });
    // Shares nothing now and what it shared before matches nothing: still can't be compared with.
    const unrelated = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "Checking", mask: "1111" }] } }, accounts: {} };
    assert.deepEqual(findDuplicateItem(unrelated, "ins_1", [{ name: "Savings", mask: "9999" }]), { itemId: "a", reason: "no-accounts" });
    // An earlier account with neither name nor mask can't rule anything out.
    const blind2 = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: null, mask: null }] } }, accounts: { x: { itemId: "a", name: "Checking", mask: "1111" } } };
    assert.deepEqual(findDuplicateItem(blind2, "ins_1", [{ name: "Savings", mask: "9999" }]), { itemId: "a", reason: "unverifiable" });
    // An empty earlier name is labeled by its mask.
    const emptyName = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "", mask: "4444" }] } }, accounts: { x: { itemId: "a", name: "Checking", mask: "1111" } } };
    assert.deepEqual(findDuplicateItem(emptyName, "ins_1", [{ name: "Anything", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "4444", previously: true });
    // A definite earlier match comes first, noting that another login hasn't loaded its accounts.
    const mixed = { items: { a: { institutionId: "ins_1", accountsFetched: true, knownAccounts: [{ name: "Savings", mask: "4444" }] }, b: { institutionId: "ins_1", accountsFetched: false } }, accounts: {} };
    assert.deepEqual(findDuplicateItem(mixed, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "Savings", previously: true, alsoUnloaded: true });
    assert.deepEqual(findDuplicateItem(mixed, "ins_1", [{ name: "Other", mask: "8888" }]), { itemId: "b", reason: "accounts-unknown" });
    // Several unloaded logins: the answer doesn't depend on their order, and another unloaded login is still noted.
    for (const order of [["a", "b"], ["b", "a"]]) {
        const items = Object.fromEntries(order.map((id) => [id, { institutionId: "ins_1", accountsFetched: false, ...(id === "a" ? { knownAccounts: [{ name: "Savings", mask: "4444" }] } : {}) }]));
        assert.deepEqual(findDuplicateItem({ items, accounts: {} }, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "Savings", previously: true, alsoUnloaded: true }, order.join());
    }
    // Several matching accounts: the one named doesn't depend on storage order.
    for (const accounts of [{ x: { itemId: "a", name: "Checking", mask: "1111" }, y: { itemId: "a", name: "Savings", mask: "4444" } }, { y: { itemId: "a", name: "Savings", mask: "4444" }, x: { itemId: "a", name: "Checking", mask: "1111" } }]) {
        const r = findDuplicateItem({ items: { a: { institutionId: "ins_1", accountsFetched: true } }, accounts }, "ins_1", [{ name: "Savings", mask: "4444" }, { name: "Checking", mask: "1111" }]);
        assert.deepEqual(r, { itemId: "a", reason: "same-account", account: "Checking", previously: false });
    }
    // Equal labels: the same answer in either order.
    for (const accounts of [{ x: { itemId: "a", name: "Checking", mask: "2222" }, y: { itemId: "a", name: "Checking", mask: "1111" } }, { y: { itemId: "a", name: "Checking", mask: "1111" }, x: { itemId: "a", name: "Checking", mask: "2222" } }]) {
        const r = findDuplicateItem({ items: { a: { institutionId: "ins_1", accountsFetched: true } }, accounts }, "ins_1", [{ name: "Checking", mask: "2222" }, { name: "Checking", mask: "1111" }]);
        assert.deepEqual(r, { itemId: "a", reason: "same-account", account: "Checking", previously: false });
    }
    // Whatever the storage order, the same answer comes back (including which login it names).
    const login = { loaded: { institutionId: "ins_1", accountsFetched: true }, unloaded: { institutionId: "ins_1", accountsFetched: false }, blank: { institutionId: "ins_1", accountsFetched: true } };
    const orderCases = [
        // [logins (id → kind), the accounts they share now, what Link reports, expected]
        [{ a: "unloaded", b: "unloaded" }, {}, [{ name: "X", mask: "1" }], { itemId: "a", reason: "accounts-unknown" }],
        [{ a: "unloaded", b: "blank" }, {}, [{ name: "X", mask: "1" }], { itemId: "a", reason: "accounts-unknown" }],
        [{ a: "blank", b: "loaded" }, { b: [{ name: "Y", mask: "2" }] }, [{ name: "X", mask: "1" }], { itemId: "a", reason: "no-accounts" }],
        [{ a: "loaded", b: "loaded" }, { a: [{ name: null, mask: null }], b: [{ name: "Y", mask: "2" }] }, [{ name: "X", mask: "1" }], { itemId: "a", reason: "unverifiable" }],
        [{ a: "loaded", b: "loaded" }, { a: [{ name: "Y", mask: "2" }], b: [{ name: "Z", mask: "3" }] }, [{ name: "X", mask: "1" }], null],
    ];
    for (const [logins, shares, linking, expected] of orderCases) {
        for (const order of [Object.keys(logins), Object.keys(logins).reverse()]) {
            const items = Object.fromEntries(order.map((id) => [id, { ...login[logins[id]] }]));
            const accounts = Object.fromEntries(order.flatMap((id) => (shares[id] ?? []).map((a, i) => [`${id}${i}`, { itemId: id, ...a }])));
            assert.deepEqual(findDuplicateItem({ items, accounts }, "ins_1", linking), expected, `${JSON.stringify(logins)} in order ${order}`);
        }
    }
    // The same login both unloaded and matching earlier isn't "another login".
    const same1 = { items: { a: { institutionId: "ins_1", accountsFetched: false, knownAccounts: [{ name: "Savings", mask: "4444" }] } }, accounts: {} };
    assert.deepEqual(findDuplicateItem(same1, "ins_1", [{ name: "Savings", mask: "4444" }]), { itemId: "a", reason: "same-account", account: "Savings", previously: true });
    // Several logins at one bank: the most useful reason wins, whatever the order.
    const shared = { name: "Savings", mask: "4444" };
    for (const order of [["a", "b"], ["b", "a"]]) {
        const items = Object.fromEntries(order.map((id) => [id, id === "a"
            ? { institutionId: "ins_1", accountsFetched: true, knownAccounts: [shared] } // shared Savings before, nothing now
            : { institutionId: "ins_1", accountsFetched: true }])); // shares Savings now (below)
        const both = { items, accounts: { y: { itemId: "b", ...shared } } };
        assert.deepEqual(findDuplicateItem(both, "ins_1", [shared]), { itemId: "b", reason: "same-account", account: "Savings", previously: false }, order.join());
        // A login that shared it before beats one sharing nothing.
        const noneAndBefore = { items, accounts: {} };
        assert.deepEqual(findDuplicateItem(noneAndBefore, "ins_1", [shared]), { itemId: "a", reason: "same-account", account: "Savings", previously: true }, order.join());
    }
    // A linked bank that shares no accounts can't be compared with.
    assert.deepEqual(findDuplicateItem({ items: { a: { institutionId: "ins_1", accountsFetched: true } }, accounts: {} }, "ins_1", [{ name: "S", mask: "1" }]), { itemId: "a", reason: "no-accounts" });
});
