import { defineAsyncComponent, type Component } from 'vue';
import { tryUseNuxtApp } from '#imports';
import { yieldToMain } from '~/utils/yield-to-main';

/**
 * Hydrate an already loaded component in its own main-thread task. Nuxt stays
 * in its hydrating state until every such component has finished. Components
 * created after hydration mount synchronously, exactly as before.
 *
 * The async wrapper introduces a Vue useId() scope only on the client.
 * Avoid SSR-visible useId() values in this subtree unless the server uses
 * the same async boundary. Prefer stable IDs passed in by the parent.
 */
export function hydrateInNextTask<T extends Component>(component: T): T {
    const nuxtApp = tryUseNuxtApp();
    if (!nuxtApp?.isHydrating) return component;
    return defineAsyncComponent({
        loader: () => Promise.resolve(component),
        hydrate(run) {
            const done = nuxtApp.deferHydration();
            let active = true;
            void yieldToMain().then(() => {
                if (!active) return;
                active = false;
                try { run(); } finally { void done(); }
            });
            return () => {
                if (!active) return;
                active = false;
                void done();
            };
        },
    }) as unknown as T;
}
