import { defineAsyncComponent, type Component } from 'vue';
import { loadAsyncComponent } from '~/utils/prefetch-when-idle';

// Key by the registered wrapper so replacement, HMR and disposal need no
// cache invalidation by ID. Only successful imports enter Vue's render cache.
const imports = new WeakMap<Component, () => Promise<Component>>();

export function lazyNavigationView(loader: () => Promise<Component>, suspensible: boolean) {
    let pending: Promise<Component> | undefined;
    const load = () => pending ??= loader().catch(error => {
        pending = undefined;
        throw error;
    });
    const view = defineAsyncComponent({
        loader: load,
        timeout: 15000,
        suspensible,
        onError(_error, retry, fail, attempts) {
            if (attempts <= 2) retry();
            else fail();
        },
    });
    imports.set(view, load);
    return view;
}

export async function prefetchNavigationView(view: Component | undefined) {
    if (!view) return;
    // A failed __asyncLoader stays rejected until Vue handles a render error.
    // Probe registry-owned factories first so an offline hover can be retried.
    await imports.get(view)?.();
    await loadAsyncComponent(view);
}
