import { test } from "node:test";
import assert from "node:assert/strict";
import { createScheduler } from "../src/scheduler.js";
import { withDefaults, isReadyToSync } from "../src/service.js";

const T0 = Date.parse("2025-07-01T12:00:00Z");
const MIN = 60_000;

/** A user record that is ready to sync (Plaid + Actual configured, one mapping). */
const readyUser = (sync = {}) => ({
    plaid: { clientId: "c", secret: "enc" },
    actual: { serverUrl: "http://a", apiKey: "enc", budgetId: "g1" },
    sync: { intervalMinutes: 60, lastRunAt: null, ...sync },
    envs: { production: { items: {}, accounts: {}, mappings: { a1: { plaidAccountId: "p1" } }, itemsCreated: [] } },
});

function setup(data, { tickMs } = {}) {
    let now = T0;
    const calls = [];
    const running = new Set();
    const locked = new Set();
    const service = {
        isRunning: (id) => running.has(id),
        isUnlocked: (id) => !locked.has(id),
        // The real readiness check, on the test's data.
        isReadyToSync: (id) => isReadyToSync(withDefaults(structuredClone(data[id]))),
        async importNow(userId, opts) {
            calls.push({ userId, opts, at: now });
            return { ok: true, errors: [] };
        },
    };
    const db = { read: () => structuredClone({ users: [], data }) };
    const logs = [];
    const log = { log: (m) => logs.push(m), error() {} };
    const scheduler = createScheduler({ db, service, clock: () => new Date(now), log, ...(tickMs ? { tickMs } : {}) });
    return { scheduler, calls, running, locked, advance: (ms) => (now += ms), logs };
}

test("users who are set up and have never synced are due right away", () => {
    const { scheduler } = setup({ ready: readyUser(), blank: {} });
    assert.deepEqual(scheduler.dueUsers(), ["ready"]);
});

test("a user is due again once their interval has passed", () => {
    const { scheduler, advance } = setup({ u: readyUser({ lastRunAt: new Date(T0).toISOString(), intervalMinutes: 30 }) });
    assert.deepEqual(scheduler.dueUsers(), []);
    advance(29 * MIN);
    assert.deepEqual(scheduler.dueUsers(), []);
    advance(1 * MIN);
    assert.deepEqual(scheduler.dueUsers(), ["u"]);
});

for (const [name, user] of [
    ["no Plaid settings", { ...readyUser(), plaid: {} }],
    ["no Actual budget", { ...readyUser(), actual: { serverUrl: "http://a", apiKey: "enc" } }],
    ["no mappings", { ...readyUser(), envs: {} }],
]) {
    test(`users with ${name} are skipped`, () => {
        assert.deepEqual(setup({ u: user }).scheduler.dueUsers(), []);
    });
}

test("a user whose import is already running is skipped", () => {
    const { scheduler, running } = setup({ u: readyUser() });
    running.add("u");
    assert.deepEqual(scheduler.dueUsers(), []);
});

test("tick runs scheduled imports one user at a time and survives failures", async () => {
    const calls = [];
    let active = 0;
    let maxActive = 0;
    const service = {
        isRunning: () => false,
        isUnlocked: () => true,
        isReadyToSync: () => true,
        async importNow(userId, opts) {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 5));
            active--;
            calls.push([userId, opts.trigger]);
            if (userId === "a") throw new Error("boom");
            return { ok: true, errors: [] };
        },
    };
    const db = { read: () => ({ data: { a: readyUser(), b: readyUser() } }) };
    const scheduler = createScheduler({ db, service, clock: () => new Date(T0), log: { log() {}, error() {} } });
    await scheduler.tick();
    assert.deepEqual(calls, [["a", "schedule"], ["b", "schedule"]], "b still runs after a fails");
    assert.equal(maxActive, 1);
});

test("overlapping ticks share the round in progress", async () => {
    const { scheduler, calls } = setup({ u: readyUser() });
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    assert.equal(calls.length, 1);
});

test("a user whose import fails without being recorded waits a full interval before the next try", async () => {
    let now = T0;
    let calls = 0;
    const service = {
        isRunning: () => false,
        isUnlocked: () => true,
        isReadyToSync: () => true,
        async importNow() {
            calls++;
            throw new Error("db write failed");
        },
    };
    const db = { read: () => ({ data: { u: readyUser({ intervalMinutes: 60 }) } }) };
    const scheduler = createScheduler({ db, service, clock: () => new Date(now), log: { log() {}, error() {} } });
    await scheduler.tick();
    now += 1 * MIN;
    await scheduler.tick();
    assert.equal(calls, 1);
    now += 60 * MIN;
    await scheduler.tick();
    assert.equal(calls, 2);
});

test("users whose credentials are locked (after a restart) are skipped, with one log line", () => {
    const { scheduler, locked, logs } = setup({ u: readyUser() });
    locked.add("u");
    assert.deepEqual(scheduler.dueUsers(), []);
    assert.deepEqual(scheduler.dueUsers(), []);
    assert.equal(logs.filter((l) => /paused until you log in/.test(l)).length, 1);
    locked.delete("u");
    assert.deepEqual(scheduler.dueUsers(), ["u"]);
});

/** Wait until `check()` is true, up to a deadline (timers on a busy machine can be late). */
async function until(check, what) {
    for (let i = 0; i < 200; i++) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`timed out waiting for: ${what}`);
}

test("start() imports right away, ticks again on its own, and stop() ends it", async () => {
    const { scheduler, calls, advance } = setup({ u: readyUser({ intervalMinutes: 1 }) }, { tickMs: 5 });
    try {
        scheduler.start();
        scheduler.start(); // starting twice doesn't start a second timer
        await until(() => calls.length === 1, "the first import");
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(calls.length, 1, "not due again yet");
        advance(2 * MIN);
        await until(() => calls.length === 2, "the import after the interval");
    } finally {
        await scheduler.stop();
    }
    advance(5 * MIN);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 2, "nothing after stop()");
});

test("Actual isn't ready to sync without an API key", () => {
    const base = { ...readyUser(), actual: { serverUrl: "http://a", apiKey: "enc", budgetId: "g1" } };
    assert.equal(isReadyToSync(withDefaults(structuredClone(base))), true);
    for (const missing of ["serverUrl", "apiKey", "budgetId"]) {
        const user = structuredClone(base);
        user.actual[missing] = "";
        assert.equal(isReadyToSync(withDefaults(user)), false, missing);
    }
});
