let pending: Promise<void> | undefined;

/** Owned by the mount-boundary plugin: resolves once the server page has finished hydrating. */
export function holdHydration(settled: Promise<void>): void {
    pending = settled.finally(() => { pending = undefined; });
}

/** Undefined when nothing is hydrating, so callers can stay synchronous. */
export function pendingHydration(): Promise<void> | undefined {
    return pending;
}
