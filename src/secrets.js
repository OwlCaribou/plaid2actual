import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);

/** Raised when a stored secret can't be decrypted. */
export class SecretError extends Error {
    name = "SecretError";
}

const KDF = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function seal(key, plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function open(key, blob) {
    const [version, iv, tag, ct] = String(blob).split(":");
    if (version !== "v1" || !iv || !tag || ct === undefined) throw new SecretError("A stored secret is corrupted.");
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
        decipher.setAuthTag(Buffer.from(tag, "base64"));
        return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
    } catch {
        throw new SecretError("Could not decrypt a stored secret.");
    }
}

/**
 * Encrypts and decrypts one user's stored secrets (Plaid secret and access tokens, Actual API key and end-to-end encryption password)
 * with their data key. AES-256-GCM.
 * @param {Buffer} dataKey 32 bytes
 */
export function createCipher(dataKey) {
    return {
        /** Empty values stay empty so "not set" is visible without decrypting. */
        encrypt(plain) {
            if (plain == null || plain === "") return "";
            return seal(dataKey, Buffer.from(String(plain), "utf8"));
        },
        decrypt(blob) {
            if (!blob) return "";
            return open(dataKey, blob).toString("utf8");
        },
    };
}

async function passwordKey(password, salt, kdf) {
    return scrypt(password, Buffer.from(salt, "base64"), 32, kdf);
}

/**
 * Create a user's keys from their new password: a random data key, stored only wrapped (encrypted) with a
 * key derived from the password. Nothing stored can decrypt anything without the password.
 * @returns {Promise<{record: {kdf: object, salt: string, wrappedKey: string}, cipher: ReturnType<typeof createCipher>}>}
 */
export async function createUserKeys(password) {
    const dataKey = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16).toString("base64");
    const wrappedKey = seal(await passwordKey(password, salt, KDF), dataKey);
    return { record: { kdf: { N: KDF.N, r: KDF.r, p: KDF.p }, salt, wrappedKey }, cipher: createCipher(dataKey) };
}

/**
 * Unlock a user's data key with their password. Also verifies the password: a wrong one fails the
 * authenticated decryption. Resolves with the user's cipher, or null for a wrong password.
 */
export async function unlockUserKeys(password, { kdf, salt, wrappedKey }) {
    const key = await passwordKey(password, salt, { ...kdf, maxmem: KDF.maxmem });
    try {
        return createCipher(open(key, wrappedKey));
    } catch {
        return null;
    }
}

/**
 * Unlocked data keys, in memory only. A restart forgets them: imports wait until the user logs in again.
 */
export function createKeyring() {
    const keys = new Map();
    return {
        set: (userId, cipher) => keys.set(userId, cipher),
        get: (userId) => keys.get(userId) ?? null,
        has: (userId) => keys.has(userId),
    };
}
