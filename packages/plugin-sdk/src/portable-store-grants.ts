import type { PluginGrant } from './manifest';

/** Closed method set shared by the portable SDK and its in-memory test transport. */
export const STORE_METHOD_GRANTS = Object.freeze({
    'settings.get': 'settings.read',
    'settings.list': 'settings.read',
    'settings.set': 'settings.write',
    'settings.delete': 'settings.write',
    'storage.get': 'storage.read',
    'storage.getRecord': 'storage.read',
    'storage.list': 'storage.read',
    'storage.listPage': 'storage.read',
    'storage.set': 'storage.write',
    'storage.delete': 'storage.write',
} as const satisfies Record<string, PluginGrant>);

export type StoreMethod = keyof typeof STORE_METHOD_GRANTS;

export function getStoreMethodGrant(method: string): PluginGrant | undefined {
    return Object.hasOwn(STORE_METHOD_GRANTS, method)
        ? STORE_METHOD_GRANTS[method as StoreMethod]
        : undefined;
}
