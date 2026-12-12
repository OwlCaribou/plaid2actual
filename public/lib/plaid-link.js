/**
 * Plaid Link (loaded from Plaid's CDN in index.html): linking new banks, relinking existing ones, and
 * finishing either after a bank's OAuth login sends the browser back with ?oauth_state_id=….
 */
import { api } from "./api.js";
import { plural } from "./format.js";
import { Kind } from "./ui.js";

const PENDING_KEY = "plaid2actual.pendingLink";

const browserLanguages = () => (navigator.languages?.length ? [...navigator.languages] : [navigator.language]);

/** How a Link session is used. The server's names for them (src/service.js). */
export const LinkMode = Object.freeze({ NEW: "new", UPDATE: "update" });

/** Remember the Link session so it can be finished after an OAuth redirect. */
function savePending(pending) {
    try {
        sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    } catch {
        // Without storage the OAuth return can't be finished; the normal flow still works.
    }
}
function takePending() {
    try {
        const raw = sessionStorage.getItem(PENDING_KEY);
        sessionStorage.removeItem(PENDING_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

/** Run Plaid Link with a token. Resolves with {publicToken, metadata}, or null if the user closed it. */
function runLink(token, receivedRedirectUri) {
    if (!window.Plaid) return Promise.reject(new Error("Plaid Link didn't load. Check your internet connection and reload the page."));
    return new Promise((resolve, reject) => {
        const handler = window.Plaid.create({
            token,
            ...(receivedRedirectUri ? { receivedRedirectUri } : {}),
            onSuccess: (publicToken, metadata) => {
                handler.destroy();
                resolve({ publicToken, metadata });
            },
            onExit: (err) => {
                handler.destroy();
                if (err) reject(new Error(err.display_message || err.error_message || "Plaid Link closed with an error."));
                else resolve(null);
            },
        });
        handler.open();
    });
}

/**
 * Tell the server about a finished Link session.
 * @returns {Promise<{message: string, kind: string}>} kind is one of Kind (ok, info or danger here)
 */
async function finish(pending, result) {
    if (pending.mode === LinkMode.UPDATE) {
        const res = await api("POST", `/api/banks/${encodeURIComponent(pending.itemId)}/relinked`, {});
        return { message: `${res.bank} is connected again.`, kind: Kind.OK };
    }
    const { publicToken, metadata } = result;
    const res = await api("POST", "/api/plaid/exchange", {
        publicToken,
        institutionId: metadata.institution?.institution_id ?? null,
        institutionName: metadata.institution?.name ?? null,
        accounts: (metadata.accounts ?? []).map((a) => ({ name: a.name ?? null, mask: a.mask ?? null })),
    });
    if (res.duplicate) return { message: res.message, kind: Kind.INFO };
    if (res.warning) return { message: res.warning, kind: Kind.DANGER };
    return { message: `Linked ${res.bank} (${plural(res.accounts, "account")}).`, kind: Kind.OK };
}

/**
 * Open Plaid Link to link a new bank (mode "new") or log in to an existing one again (mode "update").
 * Resolves with a message to show, or null if the user closed Link.
 */
export async function connectBank({ mode = LinkMode.NEW, itemId } = {}) {
    const { linkToken } = await api("POST", "/api/plaid/link-token", { mode, itemId, languages: browserLanguages() });
    const pending = { mode, itemId, linkToken };
    savePending(pending);
    try {
        const result = await runLink(linkToken);
        return result ? await finish(pending, result) : null;
    } finally {
        takePending();
    }
}

/**
 * If the page was opened by a bank's OAuth redirect, reopen Link to finish what was started.
 * Resolves with a message to show, or null when there was nothing to finish.
 */
export async function resumeOAuthRedirect() {
    const params = new URLSearchParams(location.search);
    if (!params.has("oauth_state_id")) return null;
    const receivedRedirectUri = location.href;
    // Drop the OAuth parameters from the address bar either way.
    history.replaceState(null, "", location.pathname + location.hash);
    const pending = takePending();
    if (!pending) return { message: "The bank login couldn't be finished here. Start it again from Banks, in the same browser.", kind: Kind.DANGER };
    const result = await runLink(pending.linkToken, receivedRedirectUri);
    return result ? finish(pending, result) : null;
}
