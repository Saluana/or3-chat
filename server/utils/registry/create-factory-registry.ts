export interface FactoryItem<T> {
    id: string;
    order?: number;
    create: () => T;
}

/** Only opt-in providers share instances. Replacing a factory invalidates its cached value. */
export function createFactoryRegistry<T, Item extends FactoryItem<T> = FactoryItem<T>>(
    { warnLabel, cacheInstances }: { warnLabel: string; cacheInstances?: boolean },
) {
    const items = new Map<string, Item>();
    const instances = new Map<string, T>();
    function register(item: Item) {
        if (import.meta.dev && items.has(item.id)) {
            console.warn(`[${warnLabel}] Replacing item: ${item.id}`);
        }
        items.set(item.id, item);
        instances.delete(item.id);
    }
    function get(id: string): T | null {
        const item = items.get(id);
        if (!item) return null;
        if (!cacheInstances) return item.create();
        if (!instances.has(id)) instances.set(id, item.create());
        return instances.get(id)!;
    }
    return { register, get, listIds: () => Array.from(items.keys()) };
}
