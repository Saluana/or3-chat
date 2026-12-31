import { useRuntimeConfig } from '#imports';

import { createFactoryRegistry, type FactoryItem } from './create-factory-registry';

export type RuntimeConfigRegistryItem<T> = FactoryItem<T>;

export interface RuntimeConfigRegistryOptions<T> {
    warnLabel: string;
    cacheInstances?: boolean;
    resolveActiveId: (config: ReturnType<typeof useRuntimeConfig>) => string | null | undefined;
}

export interface RuntimeConfigRegistry<T, TItem extends RuntimeConfigRegistryItem<T>> {
    register(item: TItem): void;
    get(id: string): T | null;
    getActive(): T | null;
    listIds(): string[];
}

export function createRuntimeConfigRegistry<
    T,
    TItem extends RuntimeConfigRegistryItem<T>,
>(options: RuntimeConfigRegistryOptions<T>): RuntimeConfigRegistry<T, TItem> {
    const registry = createFactoryRegistry<T, TItem>(options);
    return {
        ...registry,
        get(id) {
            return id ? registry.get(id) : null;
        },
        getActive() {
            const id = options.resolveActiveId(useRuntimeConfig());
            return id ? registry.get(id) : null;
        },
    };
}
