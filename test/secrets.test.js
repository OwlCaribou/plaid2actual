import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipher, hashPassword, verifyPassword, SecretError } from "../secrets.js";

const KEY = "a".repeat(64);

test("encrypt/decrypt round-trips and never stores the plaintext", () => {
    const cipher = createCipher(KEY);
    const blob = cipher.encrypt("access-sandbox-123");
    assert.match(blob, /^v1:/);
    assert.ok(!blob.includes("access-sandbox-123"));
    assert.equal(cipher.decrypt(blob), "access-sandbox-123");
});

test("each encryption uses a fresh IV", () => {
    const cipher = createCipher(KEY);
    assert.notEqual(cipher.encrypt("same"), cipher.encrypt("same"));
});

test("empty values stay empty", () => {
    const cipher = createCipher(KEY);
    assert.equal(cipher.encrypt(""), "");
    assert.equal(cipher.encrypt(null), "");
    assert.equal(cipher.decrypt(""), "");
});

test("a different SECRET_KEY can't decrypt, with a helpful error", () => {
    const blob = createCipher(KEY).encrypt("secret");
    assert.throws(() => createCipher("b".repeat(64)).decrypt(blob), (e) => e instanceof SecretError && /SECRET_KEY/.test(e.message));
});

test("tampered ciphertext is rejected", () => {
    const cipher = createCipher(KEY);
    const [v, iv, tag, ct] = cipher.encrypt("secret").split(":");
    const flipped = Buffer.from(ct, "base64");
    flipped[0] ^= 1;
    assert.throws(() => cipher.decrypt([v, iv, tag, flipped.toString("base64")].join(":")), SecretError);
    assert.throws(() => cipher.decrypt("garbage"), SecretError);
});

test("session key is derived from SECRET_KEY and differs from the encryption key", () => {
    assert.equal(createCipher(KEY).sessionKey, createCipher(KEY).sessionKey);
    assert.notEqual(createCipher(KEY).sessionKey, createCipher("b".repeat(64)).sessionKey);
});

test("passwords are hashed with a salt and verified", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    assert.notEqual(a, b, "salted");
    assert.ok(!a.includes("correct horse"));
    assert.equal(await verifyPassword("correct horse battery", a), true);
    assert.equal(await verifyPassword("wrong password!", a), false);
    assert.equal(await verifyPassword("anything", "not-a-hash"), false);
});
