/** Opening Plaid Link (loaded from Plaid's CDN in index.html). */
import { api } from "./api.js";

const browserLanguages = () => navigator.languages?.length ? [...navigator.languages] : [navigator.language];

/**
 * Open Plaid Link. mode "new" links another bank; mode "update" logs in to an existing one again.
 * Resolves with {publicToken, metadata} on success, or null if the user closed Link.
 */
export async function openPlaidLink({ mode = "new", itemId } = {}) {
    if (!window.Plaid) throw new Error("Plaid Link didn't load. Check your internet connection and reload the page.");
    const { linkToken } = await api("POST", "/api/plaid/link-token", { mode, itemId, languages: browserLanguages() });
    return new Promise((resolve, reject) => {
        const handler = window.Plaid.create({
            token: linkToken,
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
