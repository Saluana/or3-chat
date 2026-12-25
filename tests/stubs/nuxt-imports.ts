// Stub for Nuxt auto-imports in Vitest context
export { createRegistry } from '../../app/composables/_registry';
import { ref, type Ref } from 'vue';

const states = new Map<string, Ref<unknown>>();
export function useState<T>(key: string, init?: () => T): Ref<T> {
    if (!states.has(key)) states.set(key, ref(init?.()));
    return states.get(key) as Ref<T>;
}

export function useCookie<T>(_name: string): Ref<T | null> {
    return ref(null) as Ref<T | null>;
}

export function useAppConfig() {
    return { ui: { icons: { loading: 'i-lucide-loader-circle' } } };
}

export function useToast() {
    return { add: () => {} };
}

export function defineNuxtPlugin<T>(plugin: T): T | unknown {
    const definePlugin = (
        globalThis as typeof globalThis & {
            defineNuxtPlugin?: (candidate: T) => unknown;
        }
    ).defineNuxtPlugin;
    return definePlugin ? definePlugin(plugin) : plugin;
}

export function useRuntimeConfig(_event?: unknown): any {
    const runtimeConfig = (
        globalThis as typeof globalThis & {
            useRuntimeConfig?: (event?: unknown) => unknown;
        }
    ).useRuntimeConfig;
    if (runtimeConfig) {
        return runtimeConfig(_event);
    }
    throw new Error('useRuntimeConfig must be mocked in tests');
}

export function tryUseNuxtApp() { return undefined; }

export function useNuxtApp(): unknown {
    const resolveNuxtApp = (
        globalThis as typeof globalThis & {
            useNuxtApp?: () => unknown;
        }
    ).useNuxtApp;
    if (resolveNuxtApp) {
        return resolveNuxtApp();
    }
    throw new Error('useNuxtApp must be mocked in tests');
}
