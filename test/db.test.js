import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, emptyDb } from "../src/db.js";

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2a-db-")), "db.json");

test("a missing file opens as an empty database", async () => {
    const db = await openDb(tmpFile());
    assert.deepEqual(db.read(), emptyDb());
});

test("updates persist across reopening, with no temp file left behind", async () => {
    const file = tmpFile();
    const db = await openDb(file);
    const result = await db.update((d) => {
        d.users.push({ id: "u1" });
        return "done";
    });
    assert.equal(result, "done");
    assert.deepEqual((await openDb(file)).read().users, [{ id: "u1" }]);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "only the owner can read it");
});

test("concurrent updates are applied one after another", async () => {
    const db = await openDb(tmpFile());
    await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
            db.update(async (d) => {
                const n = d.data.counter ?? 0;
                await new Promise((r) => setTimeout(r, Math.random() * 3));
                d.data.counter = n + 1;
                d.users.push(i);
            })
        )
    );
    assert.equal(db.read().data.counter, 20);
    assert.equal(db.read().users.length, 20);
});

test("a failed update changes nothing and doesn't block later updates", async () => {
    const file = tmpFile();
    const db = await openDb(file);
    await db.update((d) => {
        d.data.x = 1;
    });
    await assert.rejects(
        db.update((d) => {
            d.data.x = 2;
            throw new Error("nope");
        }),
        /nope/
    );
    assert.equal(db.read().data.x, 1);
    assert.equal((await openDb(file)).read().data.x, 1);
    await db.update((d) => {
        d.data.x = 3;
    });
    assert.equal(db.read().data.x, 3);
});

test("read() returns a copy", async () => {
    const db = await openDb(tmpFile());
    db.read().users.push("sneaky");
    assert.deepEqual(db.read().users, []);
});

test("a corrupt file is an error, not silently replaced", async () => {
    const file = tmpFile();
    fs.writeFileSync(file, "{not json");
    await assert.rejects(openDb(file), /Could not read/);
});
