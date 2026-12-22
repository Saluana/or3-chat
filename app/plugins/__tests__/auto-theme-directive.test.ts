import { createApp, defineComponent, h, nextTick, ref, withDirectives, resolveDirective } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('v-theme lifecycle', () => {
    afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

    it('keeps decorations and inputs current', async () => {
        const activeTheme = ref('first');
        const resolversVersion = ref(0);
        const identifier = ref('one');
        const context = ref('chat');
        const hostClass = ref('host');
        const tick = ref(0);
        const resolve = vi.fn(({ identifier, context }: { identifier: string; context: string }) => ({
            props: { class: `theme-${activeTheme.value}-${identifier}-${context}-${resolversVersion.value}` },
        }));
        const resolver = { resolve, hasElementDependencies: () => false };
        vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
        const plugin = (await import('../91.auto-theme.client')).default;
        const app = createApp(defineComponent({
            setup: () => () => withDirectives(h('div', { class: hostClass.value }), [
                [resolveDirective('theme')!, { identifier: identifier.value, context: context.value, tick: tick.value }],
            ]),
        }));
        (plugin as any)({ vueApp: app, $theme: { activeTheme, resolversVersion, getResolver: () => resolver } });
        const root = document.createElement('div');
        document.body.append(root);
        app.mount(root);
        const el = root.firstElementChild!;
        tick.value++;
        await nextTick();
        expect(el.classList.contains('theme-first-one-chat-0')).toBe(true);
        hostClass.value = 'changed';
        await nextTick();
        expect(el.classList.contains('theme-first-one-chat-0')).toBe(true);
        identifier.value = 'two'; context.value = 'sidebar';
        await nextTick();
        expect(el.classList.contains('theme-first-one-chat-0')).toBe(false);
        expect(el.classList.contains('theme-first-two-sidebar-0')).toBe(true);
        activeTheme.value = 'second';
        await nextTick();
        resolversVersion.value++;
        await nextTick();
        expect(el.classList.contains('theme-second-two-sidebar-1')).toBe(true);
        app.unmount();
        activeTheme.value = 'third';
        await nextTick();
        expect(el.classList.contains('theme-second-two-sidebar-1')).toBe(false);
    });
    it('recalculates for live attributes and automatic ancestry', async () => {
        const tick = ref(0);
        const attr = ref('one');
        const resolve = vi.fn(({ element, context }: any) => ({
            props: { class: `result-${element.getAttribute('title')}-${context}` },
        }));
        vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
        const plugin = (await import('../91.auto-theme.client')).default;
        const app = createApp(defineComponent({
            setup: () => () => withDirectives(h('div', { title: attr.value }), [
                [resolveDirective('theme')!, { tick: tick.value }],
            ]),
        }));
        const activeTheme = ref('first');
        const resolversVersion = ref(0);
        (plugin as any)({ vueApp: app, $theme: { activeTheme, resolversVersion, getResolver: () => ({ resolve, hasElementDependencies: () => true }) } });
        const root = document.createElement('div');
        document.body.append(root);
        app.mount(root);
        const el = root.firstElementChild!;
        attr.value = 'two';
        await nextTick();
        expect(el.classList.contains('result-two-global')).toBe(true);
        root.setAttribute('data-context', 'chat');
        tick.value++;
        await nextTick();
        expect(el.classList.contains('result-two-chat')).toBe(true);
        const sidebar = document.createElement('div');
        sidebar.dataset.context = 'sidebar';
        document.body.append(sidebar);
        sidebar.append(el);
        tick.value++;
        await nextTick();
        expect(el.classList.contains('result-two-sidebar')).toBe(true);
        app.unmount();
    });

});

it('defers hidden pane updates until reveal or swipe preview, using the latest binding', async () => {
    const activeTheme = ref('first');
    const id = ref('old');
    const resolve = vi.fn(({ identifier }) => ({ props: { class: activeTheme.value + '-' + identifier } }));
    vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
    const plugin = (await import('../91.auto-theme.client')).default;
    const app = createApp({
        render: () => withDirectives(h('div'), [[resolveDirective('theme')!, id.value]]),
    });
    (plugin as any)({ vueApp: app, $theme: { activeTheme, resolversVersion: ref(0), getResolver: () => ({ resolve }) } });
    const pane = document.createElement('div');
    document.body.append(pane);
    app.mount(pane);
    try {
        pane.classList.add('workspace-pane-cached-hidden');
        activeTheme.value = 'second';
        id.value = 'new';
        await nextTick();
        expect(resolve).toHaveBeenCalledOnce();
        pane.dataset.swipePreview = '';
        await Promise.resolve();
        expect(pane.firstElementChild?.className).toBe('second-new');
        delete pane.dataset.swipePreview;
        activeTheme.value = 'third';
        await nextTick();
        expect(resolve).toHaveBeenCalledTimes(2);
        pane.classList.remove('workspace-pane-cached-hidden');
        await Promise.resolve();
        expect(pane.firstElementChild?.className).toBe('third-new');
    } finally {
        app.unmount();
        pane.remove();
        vi.unstubAllGlobals();
    }
});

it('restores only owned styles and attributes, preserving Vue changes and custom property case', async () => {
    const activeTheme = ref('first');
    const host = ref('1px');
    const props = { style: { borderRadius: '5px', marginTop: '3px', '--myVar': 'red' }, 'data-theme-size': 'large' };
    vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup);
    const plugin = (await import('../91.auto-theme.client')).default;
    const app = createApp({
        render: () => withDirectives(h('div', {
            style: { borderRadius: host.value }, 'data-theme-size': host.value,
        }), [[resolveDirective('theme')!]]),
    });
    const resolve = () => ({ props: activeTheme.value === 'first' ? props : {} });
    (plugin as any)({ vueApp: app, $theme: { activeTheme, resolversVersion: ref(0), getResolver: () => ({ resolve }) } });
    const root = document.createElement('div');
    app.mount(root);
    const el = root.firstElementChild as HTMLElement;
    try {
        expect(el.style.borderRadius).toBe('5px');
        expect(el.style.getPropertyValue('--myVar')).toBe('red');
        host.value = '9px';
        await nextTick();
        expect(el.style.borderRadius).toBe('9px');
        activeTheme.value = 'second';
        await nextTick();
        expect(el.style.borderRadius).toBe('9px');
        expect(el.dataset.themeSize).toBe('9px');
        expect(el.style.marginTop).toBe('');
        expect(el.style.getPropertyValue('--myVar')).toBe('');
    } finally {
        app.unmount();
        vi.unstubAllGlobals();
    }
    expect(el.dataset.themeSize).toBe('9px');
});
