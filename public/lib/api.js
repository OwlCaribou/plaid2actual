/** Calls to the plaid2actual JSON API. */

export class ApiError extends Error {
    name = "ApiError";
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

let onUnauthorized = () => {};

/** Called when the session has expired, so the app can show the login page. */
export function setUnauthorizedHandler(fn) {
    onUnauthorized = fn;
}

/**
 * @param {"GET" | "POST" | "PUT" | "DELETE"} method
 * @param {string} path
 * @param {unknown} [body] sent as JSON
 */
export async function api(method, path, body) {
    let res;
    try {
        res = await fetch(path, {
            method,
            credentials: "same-origin",
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch {
        throw new ApiError("Can't reach plaid2actual. Check that the container is running.", 0);
    }
    let data = null;
    try {
        data = await res.json();
    } catch {
        // Empty or non-JSON body.
    }
    if (res.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/setup")) onUnauthorized();
    if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status}).`, res.status);
    return data;
}
