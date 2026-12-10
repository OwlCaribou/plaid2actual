import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);

/** Raised when a stored secret can't be decrypted, almost always because SECRET_KEY changed. */
export class SecretError extends Error {
    name = "SecretError";
}

/**
 * Encryption for secrets stored in the database (Plaid secret and access tokens, Actual passwords).
 * AES-256-GCM with a key derived from SECRET_KEY; a second derived key signs session cookies.
 */
export function createCipher(secretKey) {
    // Fixed salt: the key must be reproducible from SECRET_KEY alone. SECRET_KEY itself carries the entropy.
    const master = crypto.scryptSync(secretKey, "plaid2actual/v1", 64);
    const encKey = master.subarray(0, 32);
    const sessionKey = master.subarray(32).toString("hex");

    return {
        sessionKey,

        /** Encrypt a string. Empty values stay empty so "not set" is visible without decrypting. */
        encrypt(plain) {
            if (plain == null || plain === "") return "";
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
            const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
            return ["v1", iv, cipher.getAuthTag(), ct].map((p) => (typeof p === "string" ? p : p.toString("base64"))).join(":");
        },

        decrypt(blob) {
            if (!blob) return "";
            const [version, iv, tag, ct] = String(blob).split(":");
            if (version !== "v1" || !iv || !tag || ct === undefined) {
                throw new SecretError("A stored secret is corrupted.");
            }
            try {
                const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, Buffer.from(iv, "base64"));
                decipher.setAuthTag(Buffer.from(tag, "base64"));
                return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
            } catch {
                throw new SecretError("Could not decrypt a stored secret. Was SECRET_KEY changed? Re-enter your settings.");
            }
        },
    };
}

const SCRYPT = { N: 16384, r: 8, p: 1 };

/** Hash a login password: `scrypt$N$r$p$salt$hash`. */
export async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, 64, SCRYPT);
    return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password, stored) {
    const [alg, N, r, p, salt, hash] = String(stored || "").split("$");
    if (alg !== "scrypt" || !salt || !hash) return false;
    const expected = Buffer.from(hash, "base64");
    const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(actual, expected);
}
