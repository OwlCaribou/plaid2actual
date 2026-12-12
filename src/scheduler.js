import { withDefaults } from "./service.js";

/**
 * Runs each user's import every `sync.intervalMinutes`. Users are processed one at a time; the Actual runner
 * serializes the Actual side anyway.
 *
 * @param {{
 *   db: { read(): any },
 *   service: { importNow(userId: string, opts: object): Promise<any>, isRunning(userId: string): boolean, isUnlocked(userId: string): boolean, isReadyToSync(userId: string): boolean },
 *   clock?: () => Date,
 *   tickMs?: number,
 *   log?: Pick<Console, "log" | "error">,
 * }} deps
 */
export function createScheduler({ db, service, clock = () => new Date(), tickMs = 60_000, log = console }) {
    let timer = null;
    let ticking = null;
    // When each user's import was last attempted, so a failure that couldn't even be recorded
    // still waits a full interval instead of retrying every tick.
    const attempted = new Map();
    // Users we've already logged as waiting for a login (their credentials are locked after a restart).
    const warnedLocked = new Set();

    /** Users whose next import is due now. */
    function dueUsers() {
        const now = clock().getTime();
        return Object.entries(db.read().data)
            .filter(([userId, raw]) => {
                const user = withDefaults(raw);
                if (!service.isReadyToSync(userId) || service.isRunning(userId)) return false;
                if (!service.isUnlocked(userId)) {
                    if (!warnedLocked.has(userId)) {
                        warnedLocked.add(userId);
                        log.log("Scheduled imports are paused until you log in (saved credentials are locked after a restart).");
                    }
                    return false;
                }
                warnedLocked.delete(userId);
                const last = Math.max(user.sync.lastRunAt ? Date.parse(user.sync.lastRunAt) : 0, attempted.get(userId) ?? 0);
                return now - last >= user.sync.intervalMinutes * 60_000;
            })
            .map(([userId]) => userId);
    }

    async function tick() {
        for (const userId of dueUsers()) {
            attempted.set(userId, clock().getTime());
            try {
                const run = await service.importNow(userId, { trigger: "schedule" });
                if (!run.ok) log.error(`Scheduled import finished with errors: ${run.errors.join("; ")}`);
            } catch (e) {
                // Recorded or user-facing errors (e.g. "already running") shouldn't stop the scheduler.
                log.error(`Scheduled import failed: ${e.message}`);
            }
        }
    }

    return {
        dueUsers,
        /** Run one round now; overlapping calls share the round in progress. */
        tick() {
            ticking ??= tick().finally(() => {
                ticking = null;
            });
            return ticking;
        },
        start() {
            if (timer) return;
            timer = setInterval(() => this.tick(), tickMs);
            timer.unref?.();
            this.tick();
        },
        async stop() {
            clearInterval(timer);
            timer = null;
            await ticking;
        },
    };
}
