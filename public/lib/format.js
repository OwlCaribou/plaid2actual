/** Display formatting. */

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const UNITS = [
    ["year", 365 * 24 * 3600],
    ["month", 30 * 24 * 3600],
    ["day", 24 * 3600],
    ["hour", 3600],
    ["minute", 60],
];

/** "3 hours ago", "in 20 minutes", "just now". */
export function relativeTime(iso, now = Date.now()) {
    if (!iso) return "never";
    const seconds = Math.round((Date.parse(iso) - now) / 1000);
    if (Math.abs(seconds) < 45) return seconds <= 0 ? "just now" : "in a moment";
    for (const [unit, size] of UNITS) {
        if (Math.abs(seconds) >= size || unit === "minute") return rtf.format(Math.round(seconds / size), unit);
    }
    return "";
}

export function dateTime(iso) {
    if (!iso) return "";
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function date(iso) {
    if (!iso) return "";
    return new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
}

const moneyFormat = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function money(n) {
    return n == null ? "—" : moneyFormat.format(n);
}

export function plural(n, one, many = `${one}s`) {
    return `${n} ${n === 1 ? one : many}`;
}

/** "360" minutes → "6 hours". */
export function duration(minutes) {
    if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
    if (minutes % 60 === 0) return plural(minutes / 60, "hour");
    return plural(minutes, "minute");
}

/** "•••• 1234" for an account mask. */
export function mask(m) {
    return m ? `•••• ${m}` : "";
}
