import fs from "node:fs/promises";

export function emptyDb() {
    return { version: 1, users: [], data: {} };
}

/**
 * A very simple database: one JSON file, loaded into memory.
 * Updates are serialized and written atomically (temp file + rename), so a crash never leaves a half-written file.
 *
 * @param {string} file path to db.json
 */
export async function openDb(file) {
    let data;
    try {
        data = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (e) {
        if (e.code !== "ENOENT") throw new Error(`Could not read ${file}: ${e.message}`, { cause: e });
        data = emptyDb();
    }

    let queue = Promise.resolve();

    return {
        /** A copy of the current data; changes to it are not saved. */
        read() {
            return structuredClone(data);
        },

        /**
         * Change the data. `fn` gets a draft to modify (it may be async); its return value is passed through.
         * The draft is saved only if `fn` succeeds, so a thrown error leaves the database unchanged.
         * @template T
         * @param {(draft: any) => T | Promise<T>} fn
         * @returns {Promise<T>}
         */
        update(fn) {
            const run = queue.then(async () => {
                const draft = structuredClone(data);
                const result = await fn(draft);
                const tmp = `${file}.tmp`;
                await fs.writeFile(tmp, JSON.stringify(draft, null, 2), { mode: 0o600 });
                await fs.rename(tmp, file);
                data = draft;
                return result;
            });
            queue = run.catch(() => {});
            return run;
        },
    };
}
