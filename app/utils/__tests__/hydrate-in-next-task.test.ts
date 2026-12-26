import { flushPromises } from '@vue/test-utils';
import { createSSRApp, h, onMounted } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { hydrateInNextTask } from '../hydrate-in-next-task';
import { holdHydration, pendingHydration } from '../hydration-gate';
import { useResponsiveState } from '~/composables/core/useResponsiveState';

const done = vi.hoisted(() => vi.fn());
const tryUseNuxtApp = vi.hoisted(() => vi.fn<() => { isHydrating: boolean; deferHydration: () => typeof done } | undefined>(
    () => ({ isHydrating: true, deferHydration: () => done })
));
vi.mock('#imports', () => ({ tryUseNuxtApp }));

it('mounts synchronously outside Nuxt and after hydration', () => {
    const child = { render: () => h('aside') };
    tryUseNuxtApp.mockReturnValueOnce(undefined);
    expect(hydrateInNextTask(child)).toBe(child);
    tryUseNuxtApp.mockReturnValueOnce({ isHydrating: false, deferHydration: () => done });
    expect(hydrateInNextTask(child)).toBe(child);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.each([true, false])('keeps the SSR node until the task runs (still mounted: %s)', async active => {
    done.mockClear();
    const mounted = vi.fn();
    const gate = Promise.withResolvers<void>();
    vi.stubGlobal('scheduler', { yield: () => gate.promise });
    const child = { setup() { onMounted(mounted); return () => h('aside', 'Sidebar'); } };
    const root = { setup() {
        const sidebar = hydrateInNextTask(child);
        return () => h(sidebar);
    } };
    const host = document.createElement('div');
    host.innerHTML = await renderToString(createSSRApp(root));
    const node = host.firstChild;
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    const app = createSSRApp(root);
    app.mount(host);
    await flushPromises();
    expect(mounted).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    if (!active) app.unmount();
    gate.resolve();
    await flushPromises();
    expect(done).toHaveBeenCalledOnce();
    expect(mounted).toHaveBeenCalledTimes(active ? 1 : 0);
    if (active) {
        expect(host.firstChild).toBe(node);
        app.unmount();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
});

it('delays switching from desktop SSR markup to mobile until the mount gate opens', async () => {
    const media = new EventTarget();
    vi.stubGlobal('matchMedia', () => Object.assign(media, { matches: false }));
    const gate = Promise.withResolvers<void>();
    holdHydration(gate.promise);
    const app = createSSRApp({ setup() {
        const state = useResponsiveState();
        return () => h('main', state.isMobile.value ? 'mobile' : 'desktop');
    } });
    const host = document.createElement('div');
    host.innerHTML = '<main>desktop</main>';
    app.mount(host);
    media.dispatchEvent(new Event('change'));
    await flushPromises();
    expect(host.textContent).toBe('desktop');
    gate.resolve();
    await pendingHydration();
    await flushPromises();
    expect(host.textContent).toBe('mobile');
    expect(pendingHydration()).toBeUndefined();
    app.unmount();
});
