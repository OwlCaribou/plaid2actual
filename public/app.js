/** App shell: session check, login, sidebar navigation and the hash router. */
import { h, mount } from "./lib/dom.js";
import { api, setUnauthorizedHandler } from "./lib/api.js";
import { loading, loadError, toast } from "./lib/ui.js";
import { renderLogin } from "./views/login.js";
import { resumeOAuthRedirect } from "./lib/plaid-link.js";

/** Pages, in sidebar order. `group` starts a labelled group in the sidebar. */
const PAGES = [
    { id: "overview", label: "Overview", load: () => import("./views/overview.js") },
    { id: "banks", label: "Banks", load: () => import("./views/banks.js") },
    { id: "mapping", label: "Account mapping", load: () => import("./views/mapping.js") },
    { id: "sync", label: "Sync & history", load: () => import("./views/sync.js") },
    { id: "plaid", label: "Plaid settings", group: "Settings", load: () => import("./views/plaid-settings.js") },
    { id: "actual", label: "Actual settings", load: () => import("./views/actual-settings.js") },
];

const root = document.getElementById("app");
let shell = null; // { main, nav, envBadge, banksDot }
let renderToken = 0;

function currentPage() {
    const id = location.hash.slice(1);
    return PAGES.find((p) => p.id === id) ?? PAGES[0];
}

export function navigate(id) {
    if (location.hash.slice(1) === id) route();
    else location.hash = id;
}

/** Update the sidebar's environment badge and attention dot from /api/status. */
async function refreshShell() {
    if (!shell) return;
    try {
        const status = await api("GET", "/api/status");
        shell.envBadge.textContent = status.env === "production" ? "Production" : status.env === "sandbox" ? "Sandbox" : "Not set up";
        shell.envBadge.className = `env-badge env-badge--${status.env || "none"}`;
        shell.banksDot.hidden = !status.needsRelink.length;
    } catch {
        // The page itself will show the problem.
    }
}

async function logout() {
    try {
        await api("POST", "/api/logout");
    } finally {
        shell = null;
        await showLogin(false);
    }
}

function buildShell() {
    const main = h("main", { class: "main", id: "main", tabindex: "-1" });
    const envBadge = h("span", { class: "env-badge" }, "…");
    const banksDot = h("span", { class: "nav__dot", title: "A bank needs attention", hidden: true });
    const menuButton = h("button", { class: "sidebar__menu btn btn--ghost", type: "button", "aria-expanded": "false", "aria-controls": "nav" }, "Menu");

    const navItems = [];
    for (const page of PAGES) {
        if (page.group) navItems.push(h("li", { class: "nav__group", role: "presentation" }, page.group));
        navItems.push(h("li", {},
            h("a", { href: `#${page.id}`, class: "nav__link", dataset: { page: page.id } }, page.label, page.id === "banks" ? banksDot : null)));
    }
    const nav = h("nav", { class: "nav", id: "nav", "aria-label": "Main" }, h("ul", {}, navItems));

    menuButton.addEventListener("click", () => {
        const open = document.body.classList.toggle("nav-open");
        menuButton.setAttribute("aria-expanded", String(open));
    });
    nav.addEventListener("click", (e) => {
        if (e.target.closest("a")) {
            document.body.classList.remove("nav-open");
            menuButton.setAttribute("aria-expanded", "false");
        }
    });

    const sidebar = h("aside", { class: "sidebar" },
        h("div", { class: "sidebar__top" },
            h("a", { href: "#overview", class: "wordmark" }, "plaid", h("span", { class: "wordmark__arrow", "aria-hidden": "true" }, "→"), "actual"),
            menuButton),
        nav,
        h("div", { class: "sidebar__foot" },
            h("div", { class: "sidebar__env" }, h("span", { class: "muted" }, "Plaid"), envBadge),
            h("button", { class: "btn btn--ghost", type: "button", onClick: logout }, "Log out")));

    // The skip link moves focus itself: changing the hash would navigate.
    const skip = h("a", { href: "#main", class: "skip-link" }, "Skip to content");
    skip.addEventListener("click", (e) => {
        e.preventDefault();
        main.focus();
    });
    mount(root, skip, h("div", { class: "layout" }, sidebar, main));
    shell = { main, nav, envBadge, banksDot };
}

async function route() {
    const current = shell;
    if (!current) return;
    const page = currentPage();
    const token = ++renderToken;
    // Stop if another page started rendering, or the shell was replaced (logout, expired session).
    const stale = () => token !== renderToken || shell !== current;
    for (const a of current.nav.querySelectorAll("a[data-page]")) {
        if (a.dataset.page === page.id) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
    }
    document.title = `${page.label} · plaid2actual`;
    mount(current.main, loading());

    const ctx = {
        navigate,
        refreshShell,
        /** Re-render the current page (after a change). */
        rerender: () => route(),
        /** Still the page being shown? Long requests check this before updating the DOM. */
        isCurrent: () => !stale(),
    };
    try {
        const view = await (await page.load()).render(ctx);
        if (stale()) return;
        mount(current.main, view);
    } catch (e) {
        if (stale()) return;
        mount(current.main, loadError(e.message, () => route()));
    }
    refreshShell();
}

async function showLogin(setupRequired, locked = false) {
    shell = null;
    document.body.classList.remove("nav-open");
    document.title = setupRequired ? "Create your password · plaid2actual" : "Log in · plaid2actual";
    mount(root, renderLogin({ setupRequired, locked, onDone: showApp, onAccountExists: () => showLogin(false) }));
}

async function showApp() {
    buildShell();
    route();
    // Back from a bank's OAuth login: finish linking it.
    try {
        const outcome = await resumeOAuthRedirect();
        if (outcome) {
            toast(outcome.message, outcome.kind);
            navigate("banks");
        }
    } catch (e) {
        toast(e.message, "danger");
    }
}

async function start() {
    setUnauthorizedHandler(async () => {
        if (!shell) return;
        shell = null;
        // After a restart every session ends; the login page then explains that imports are paused.
        let locked = false;
        try {
            locked = (await api("GET", "/api/session")).locked;
        } catch {
            // Show the plain login page.
        }
        toast(locked ? "plaid2actual restarted. Log in to resume imports." : "Your session ended. Log in again.", "info");
        showLogin(false, locked);
    });
    window.addEventListener("hashchange", route);
    try {
        const session = await api("GET", "/api/session");
        if (session.user) showApp();
        else showLogin(session.setupRequired, session.locked);
    } catch (e) {
        mount(root, h("div", { class: "boot" }, loadError(e.message, start)));
    }
}

start();
