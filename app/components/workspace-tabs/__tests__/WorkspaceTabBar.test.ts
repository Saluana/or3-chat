import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { fakeCloud, cloudAgentRow } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { CLOUD_PANE, setCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import WorkspaceTabBar from '../WorkspaceTabBar.vue';
import { computed, nextTick, ref, TransitionGroup, watch } from 'vue';
import WorkspaceChrome from '../WorkspaceChrome.vue';
import WorkspaceTabSwitcher from '../WorkspaceTabSwitcher.vue';
import { IconRegistry } from '~/theme/_shared/icon-registry';
import retroIcons from '~/theme/retro/icons.config';
import blankIcons from '~/theme/blank/icons.config';

const iconTheme = ref('blank');
const iconRegistry = new IconRegistry();
iconRegistry.registerTheme('blank', blankIcons);
iconRegistry.registerTheme('retro', retroIcons);
watch(iconTheme, (next) => iconRegistry.setActiveTheme(next), {
    immediate: true,
    flush: 'sync',
});

vi.mock('#app', () => ({
    useNuxtApp: () => ({ $iconRegistry: iconRegistry }),
}));
vi.mock('~/composables/useThemeResolver', () => ({
    useThemeResolver: () => ({ activeTheme: iconTheme }),
    useThemeOverrides: () => computed(() => ({ class: iconTheme.value })),
}));

const tabs = [
    {
        id: 'tab-chat',
        resource: { kind: 'chat' as const, threadId: 'chat-1' },
        cachedTitle: 'First chat',
        createdAt: 1,
        lastActivatedAt: 1,
        ephemeral: false,
    },
    {
        id: 'tab-doc',
        resource: { kind: 'document' as const, documentId: 'doc-1' },
        cachedTitle: 'Release notes',
        createdAt: 2,
        lastActivatedAt: 2,
        ephemeral: false,
    },
];

function mountBar() {
    return mount(WorkspaceTabBar, {
        props: {
            tabs,
            activeTabId: 'tab-chat',
            visibleTabIds: new Set(['tab-chat']),
        },
        attachTo: document.body,
        global: {
            stubs: {
                UPopover: { template: '<div><slot /><slot name="content" /></div>' },
                UIcon: { template: '<span />' },
            },
        },
    });
}

function contextMenu(): HTMLElement | null {
    return document.body.querySelector('.workspace-tab-context');
}

describe('WorkspaceTabBar', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        setCloudAgents(null);
    });

    it('uses the provider bird in Dot tabs and puts it to sleep on disconnect', async () => {
        const { server, open } = fakeCloud({ agents: [cloudAgentRow({ provider: 'chatgpt', id: 'dot' })] });
        const cloud = open();
        setCloudAgents(cloud);
        await cloud.load();
        const wrapper = mountBar();
        await wrapper.setProps({ tabs: [{ ...tabs[0]!, resource: { kind: 'app', appId: CLOUD_PANE, recordId: 'dot' } }] });
        expect(wrapper.getComponent({ name: 'AgentAvatar' }).props()).toMatchObject({ agentKey: 'chatgpt', sleeping: false, size: 'tab' });
        server.setAgent('dot', { status: 'revoked' });
        await cloud.load();
        await nextTick();
        expect(wrapper.getComponent({ name: 'AgentAvatar' }).props('sleeping')).toBe(true);
        wrapper.unmount();
    });

    it('updates theme and registry icons without updating or measuring the tab group', async () => {
        iconTheme.value = 'blank';
        const updates = vi.fn();
        const wrapper = mount(WorkspaceTabBar, {
            props: { tabs, activeTabId: 'tab-chat', visibleTabIds: new Set(['tab-chat']) },
            attachTo: document.body,
            global: {
                mixins: [{
                    beforeUpdate() {
                        if (this.$.type === TransitionGroup || this.$.type === WorkspaceTabBar) {
                            updates(this.$.type);
                        }
                    },
                }],
                stubs: {
                    TransitionGroup: false,
                    UIcon: { props: ['name'], template: '<span :data-icon="name" />' },
                },
            },
        });
        await nextTick();
        const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
        const style = vi.spyOn(window, 'getComputedStyle');
        const isTab = (el: unknown) => el instanceof Element && el.matches('.workspace-tab-wrap');
        try {
            const icon = (selector: string) => wrapper.get(selector + ' [data-icon]').attributes('data-icon');
            expect(icon('.workspace-tab-icon')).toBe('blank-solar:chat-square-line-linear');
            iconTheme.value = 'retro';
            await nextTick();
            expect(icon('.workspace-tab-icon')).toBe('retro-pixel:chat');
            expect(icon('.workspace-tab-close')).toBe('retro-pixel:close');

            iconRegistry.registerTheme('retro', { ...retroIcons, 'shell.tab.close': 'custom:close' });
            await nextTick();
            expect(icon('.workspace-tab-close')).toBe('custom:close');
            expect(updates).not.toHaveBeenCalled();
            expect(rect.mock.contexts.some(isTab)).toBe(false);
            expect(style.mock.calls.some(([el]) => isTab(el))).toBe(false);

            // Confirm this mount exercises Vue's real group and its layout reads.
            await wrapper.setProps({ activeTabId: 'tab-doc' });
            expect(updates).toHaveBeenCalledWith(TransitionGroup);
            expect(rect.mock.contexts.some(isTab)).toBe(true);
            expect(style.mock.calls.some(([el]) => isTab(el))).toBe(true);
        } finally {
            rect.mockRestore();
            style.mockRestore();
            wrapper.unmount();
            iconRegistry.registerTheme('retro', retroIcons);
            iconTheme.value = 'blank';
        }
    });

    it('moves focus within the overflow menu without activating a tab', async () => {
        const wrapper = mountBar();
        const strip = wrapper.get('.workspace-tab-bar');
        Object.defineProperty(strip.element, 'scrollWidth', { value: 1000 });
        await strip.trigger('scroll');
        await vi.waitFor(() => expect(wrapper.findAll('.workspace-tab-overflow-item')).toHaveLength(2));
        const items = wrapper.findAll<HTMLButtonElement>('.workspace-tab-overflow-item');
        items[0]!.element.focus();
        for (const [key, index] of [['ArrowDown', 1], ['Home', 0], ['End', 1], ['ArrowUp', 0], ['ArrowUp', 1], ['ArrowDown', 0]] as const) {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
            expect(document.activeElement).toBe(items[index]!.element);
        }
        expect(wrapper.emitted('activate')).toBeUndefined();
        wrapper.unmount();
    });

    it('uses a roving tablist and activates adjacent tabs from the keyboard', async () => {
        const scrollIntoView = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            value: scrollIntoView,
        });
        const wrapper = mountBar();
        const tabButtons = wrapper.findAll('[role="tab"]');
        expect(tabButtons[0]?.attributes('tabindex')).toBe('0');
        expect(tabButtons[1]?.attributes('tabindex')).toBe('-1');
        expect(tabButtons[0]?.attributes('aria-controls')).toBe(
            'workspace-pane-tab-chat'
        );
        expect(tabButtons[1]?.attributes('aria-controls')).toBeUndefined();

        await wrapper.get('[role="tablist"]').trigger('keydown', {
            key: 'ArrowRight',
        });
        expect(wrapper.emitted('activate')).toEqual([
            ['tab-doc', 'keyboard'],
        ]);
        wrapper.unmount();
    });

    it('focuses a context-menu action and restores tab focus on Escape', async () => {
        const wrapper = mountBar();
        const tab = wrapper.findAll('[role="tab"]')[1]!;
        await tab.trigger('contextmenu', { clientX: 20, clientY: 30 });
        await wrapper.vm.$nextTick();

        const firstItem = contextMenu()?.querySelector<HTMLButtonElement>(
            '[role="menuitem"]'
        );
        expect(document.activeElement).toBe(firstItem);

        window.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
        await wrapper.vm.$nextTick();

        expect(contextMenu()).toBeNull();
        expect(document.activeElement).toBe(tab.element);
        wrapper.unmount();
    });

    it('keeps the new-tab action outside the horizontally scrolling tablist', () => {
        const wrapper = mountBar();
        expect(wrapper.find('[role="tablist"] .workspace-tab-new').exists()).toBe(false);
        expect(wrapper.get('.workspace-tab-new').attributes('aria-label')).toBe('New chat');
        wrapper.unmount();
    });

    it('provides accessible close and split actions without closing a tab on normal click', async () => {
        const wrapper = mountBar();
        await wrapper.get('.workspace-tab-close').trigger('click');
        expect(wrapper.emitted('close')).toEqual([['tab-chat']]);

        await wrapper
            .findAll('[role="tab"]')[1]!
            .trigger('contextmenu', { clientX: 20, clientY: 30 });
        const firstItem = contextMenu()?.querySelector('[role="menuitem"]');
        expect(firstItem).toBeTruthy();
        (firstItem as HTMLButtonElement).click();
        await wrapper.vm.$nextTick();
        expect(wrapper.emitted('close')).toEqual([
            ['tab-chat'],
            ['tab-doc'],
        ]);
        wrapper.unmount();
    });

    it('offers Pin/Unpin only for tabs that can be pinned and reports the choice', async () => {
        const wrapper = mount(WorkspaceTabBar, {
            props: {
                tabs,
                activeTabId: 'tab-chat',
                visibleTabIds: new Set(['tab-chat']),
                pinnableTabIds: new Set(['tab-doc']),
                pinnedTabIds: new Set(['tab-doc']),
            },
            attachTo: document.body,
            global: { stubs: { UIcon: { template: '<span />' } } },
        });
        const labels = () => Array.from(contextMenu()?.querySelectorAll('[role="menuitem"]') ?? []).map((item) => item.textContent?.trim());
        await wrapper.findAll('[role="tab"]')[0]!.trigger('contextmenu', { clientX: 20, clientY: 30 });
        expect(labels().some((label) => /pin/i.test(label ?? ''))).toBe(false);
        window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        await wrapper.vm.$nextTick();

        await wrapper.findAll('[role="tab"]')[1]!.trigger('contextmenu', { clientX: 20, clientY: 30 });
        expect(labels()).toContain('Unpin from sidebar');
        const item = Array.from(contextMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((entry) => /Unpin/.test(entry.textContent ?? ''))!;
        item.click();
        await wrapper.vm.$nextTick();
        expect(wrapper.emitted('toggle-pin')).toEqual([['tab-doc']]);
        wrapper.unmount();
    });

    it('dismisses the context menu when the user clicks outside it', async () => {
        const wrapper = mountBar();
        await wrapper
            .findAll('[role="tab"]')[0]!
            .trigger('contextmenu', { clientX: 20, clientY: 30 });
        expect(contextMenu()).toBeTruthy();

        window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        await wrapper.vm.$nextTick();

        expect(contextMenu()).toBeNull();
        wrapper.unmount();
    });

    it('reorders after a real pointer drag without activating the source tab', async () => {
        const wrapper = mountBar();
        const wrappers = wrapper.findAll('.workspace-tab-wrap');
        vi.spyOn(wrappers[1]!.element, 'getBoundingClientRect').mockReturnValue(
            {
                left: 100,
                width: 100,
                right: 200,
                top: 0,
                bottom: 32,
                height: 32,
                x: 100,
                y: 0,
                toJSON: () => ({}),
            }
        );

        const source = wrappers[0]!.element;
        const pointer = { bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true };
        source.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, button: 0, clientX: 10 }));
        source.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: 250 }));
        await wrapper.setProps({ activeTabId: 'tab-doc', visibleTabIds: new Set(['tab-doc']) });
        expect(wrapper.get('.workspace-tab-bar').classes()).toContain('is-drag-active');
        expect(source.classList.contains('is-dragging')).toBe(true);
        source.dispatchEvent(new PointerEvent('pointerup', { ...pointer, clientX: 250 }));
        await wrapper.vm.$nextTick();

        expect(wrapper.emitted('reorder')).toEqual([['tab-chat', 1]]);
        expect(wrapper.emitted('activate')).toBeUndefined();
        expect(wrapper.get('.workspace-tab-bar').classes()).not.toContain('is-drag-active');
        expect(source.classList.contains('is-dragging')).toBe(false);
        wrapper.unmount();
    });
});

describe.each(['bar', 'switcher', 'mobile'] as const)('workspace tab icons in the %s view', (view) => {
    it('updates open tabs on theme switches while preserving blank and custom app icons', async () => {
        iconTheme.value = 'blank';
        const iconTabs = [
            ...tabs,
            { ...tabs[0]!, id: 'tab-files', resource: { kind: 'app' as const, appId: 'or3-files' }, cachedTitle: 'Files' },
            { ...tabs[0]!, id: 'tab-plugin', resource: { kind: 'app' as const, appId: 'plugin-app' }, cachedTitle: 'Plugin app' },
            { ...tabs[0]!, id: 'tab-generic', resource: { kind: 'app' as const, appId: 'generic-app' }, cachedTitle: 'Generic app' },
        ];
        const component = view === 'bar' ? WorkspaceTabBar : view === 'switcher' ? WorkspaceTabSwitcher : WorkspaceChrome;
        const wrapper = mount(component, {
            props: {
                tabs: iconTabs, activeTabId: 'tab-chat', visibleTabIds: new Set(['tab-chat']),
                iconByTabId: new Map([['tab-files', 'i-lucide-files'], ['tab-plugin', 'custom:planet']]),
                ...(view === 'mobile' ? { mobile: true } : view === 'switcher' ? { open: true } : {}),
            },
            global: {
                stubs: {
                    UIcon: { props: ['name'], template: '<span :data-icon="name" />' },
                    UButton: { template: '<button><slot /></button>' },
                    UTooltip: { template: '<div><slot /></div>' },
                    UModal: { props: ['open'], template: '<div v-if="open"><slot name="header" /><slot name="body" /><slot name="footer" /></div>' },
                    UInput: true, USelectMenu: true,
                },
            },
        });
        for (const theme of ['blank', 'retro', 'blank'] as const) {
            iconTheme.value = theme;
            await nextTick();
            const expected = theme === 'retro'
                ? ['retro-pixel:chat', 'retro-pixel:note', 'retro-pixel:files', 'custom:planet', 'retro-pixel:grid']
                : ['blank-solar:chat-square-line-linear', 'blank-solar:document-text-linear', 'blank-solar:documents-linear', 'custom:planet', 'blank-solar:panels-top-left-linear'];
            for (const [index, tab] of iconTabs.entries()) {
                if (view === 'mobile') await wrapper.setProps({ activeTabId: tab.id });
                const row = view === 'bar'
                    ? wrapper.get(`[data-tab-id="${tab.id}"]`)
                    : view === 'switcher'
                        ? wrapper.findAll('.workspace-tab-switcher-option').find(option => option.text().includes(tab.cachedTitle))!
                        : wrapper.get('.workspace-chrome-active-title');
                expect(row.get('.app-icon [data-icon]').attributes('data-icon')).toBe(expected[index]);
            }
            if (view === 'bar') {
                expect(wrapper.get('.workspace-tab-close [data-icon]').attributes('data-icon')).toBe(
                    theme === 'retro' ? 'retro-pixel:close' : 'blank-solar:close-linear'
                );
            }
        }
        wrapper.unmount();
    });
});
