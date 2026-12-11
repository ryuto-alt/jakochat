/*
 * phoenix.storage rewrites the whole plugin file on every set(), so writes are batched:
 * save() marks a key dirty and a single flush runs shortly after. flush() is also called on unload.
 */

const FLUSH_DELAY_MS = 1500;

const pending = new Map<string, () => unknown>();
let scheduled = false;

export function flush() {
    for (const [key, value] of pending) {
        try {
            phoenix.storage.set(key, value());
        } catch (e) {
            phoenix.log.warn("storage write failed", key, e instanceof Error ? e.message : String(e));
        }
    }
    pending.clear();
}

/** Writes `value()` to `key` after a short delay (latest value wins). */
export function save(key: string, value: () => unknown) {
    pending.set(key, value);
    if (scheduled) return;
    scheduled = true;
    void phoenix.sleep(FLUSH_DELAY_MS).then(() => {
        scheduled = false;
        flush();
    }, () => {
        scheduled = false;
    });
}

export function remove(key: string) {
    pending.delete(key);
    try {
        phoenix.storage.delete(key);
    } catch { }
}

export function read<T>(key: string): T | undefined {
    try {
        return phoenix.storage.get<T>(key);
    } catch {
        return undefined;
    }
}
