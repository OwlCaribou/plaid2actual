/** Login sessions (signed, stateless cookies) and login throttling. */

export const SESSION_COOKIE = "p2a_session";
export const SESSION_DAYS = 7;

/**
 * @param {{clock?: () => Date}} [opts]
 */
export function createSessions({ clock = () => new Date() } = {}) {
    return {
        /** Sign the user in: `userId.expiresAtMs`, HMAC-signed by @fastify/cookie with a per-process key. */
        issue(request, reply, userId) {
            const maxAge = SESSION_DAYS * 24 * 60 * 60;
            reply.setCookie(SESSION_COOKIE, `${userId}.${clock().getTime() + maxAge * 1000}`, {
                signed: true,
                httpOnly: true,
                sameSite: "strict",
                // Behind an HTTPS reverse proxy (trustProxy), mark the cookie Secure.
                secure: request.protocol === "https",
                path: "/",
                maxAge,
            });
        },

        clear(reply) {
            reply.clearCookie(SESSION_COOKIE, { path: "/" });
        },

        /** The signed-in user's id, or null when there's no valid, unexpired session. */
        userId(request) {
            const raw = request.cookies?.[SESSION_COOKIE];
            if (!raw) return null;
            const { valid, value } = request.unsignCookie(raw);
            if (!valid || !value) return null;
            const dot = value.lastIndexOf(".");
            const userId = value.slice(0, dot);
            const expires = Number(value.slice(dot + 1));
            if (!userId || !Number.isFinite(expires) || expires <= clock().getTime()) return null;
            return userId;
        },
    };
}

/**
 * Slows down password guessing: after `max` failures for a key, refuse logins for `lockMs`.
 * In memory, so a restart resets it, which is fine for a self-hosted single-user app.
 */
export function createThrottle({ max = 5, lockMs = 60_000, clock = () => new Date() } = {}) {
    const entries = new Map(); // key → {failures, lockedUntil}

    return {
        /** Seconds until `key` may try again, or 0. */
        retryAfter(key) {
            const entry = entries.get(key);
            if (!entry?.lockedUntil) return 0;
            const ms = entry.lockedUntil - clock().getTime();
            if (ms <= 0) {
                entries.delete(key);
                return 0;
            }
            return Math.ceil(ms / 1000);
        },
        fail(key) {
            const entry = entries.get(key) ?? { failures: 0, lockedUntil: 0 };
            entry.failures++;
            if (entry.failures >= max) {
                entry.failures = 0;
                entry.lockedUntil = clock().getTime() + lockMs;
            }
            entries.set(key, entry);
        },
        succeed(key) {
            entries.delete(key);
        },
        /** Take back one counted failure (an attempt that turned out not to be a wrong guess). Other failures stay. */
        forgive(key) {
            const entry = entries.get(key);
            if (!entry) return;
            if (entry.lockedUntil) {
                // Callers check retryAfter first, so a lock here came from the failure being taken back.
                entry.lockedUntil = 0;
                entry.failures = max - 1;
            } else if (entry.failures > 0) {
                entry.failures--;
            }
            if (entry.failures === 0 && !entry.lockedUntil) entries.delete(key);
        },
    };
}
