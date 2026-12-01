export function readonlySet<T>(values: readonly T[]): ReadonlySet<T> {
    const set = new Set(values);
    const facade = {
        get size() {
            return set.size;
        },
        has: (value: T) => set.has(value),
        forEach: (
            callback: (value: T, value2: T, set: ReadonlySet<T>) => void,
            thisArg?: unknown
        ) => set.forEach((value) => callback.call(thisArg, value, value, facade)),
        entries: () => set.entries(),
        keys: () => set.keys(),
        values: () => set.values(),
        [Symbol.iterator]: () => set[Symbol.iterator](),
    } as ReadonlySet<T>;
    return Object.freeze(facade);
}

export function notifyPluginListener<T>(
    listener: (payload: T) => void | Promise<void>,
    payload: T
): void {
    try {
        const result = listener(payload);
        if (result && typeof (result as Promise<void>).then === 'function') {
            void (result as Promise<void>).catch(() => undefined);
        }
    } catch {
        // A subscriber cannot abort a host lifecycle transition or another
        // subscriber's delivery. Recovery is a fresh snapshot, not a replay.
    }
}
