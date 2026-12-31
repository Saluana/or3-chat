import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import PaneHeader from '../PaneHeader.vue';

afterEach(() => vi.unstubAllGlobals());

it('preserves the legacy header slot, attributes and multi-pane clearance', async () => {
    const panes = ref([{}]);
    vi.stubGlobal('__or3MultiPaneApi', { panes });
    const wrapper = mount(PaneHeader, {
        attrs: { class: 'tasks' },
        slots: { default: 'Task list' },
    });
    const header = wrapper.get('header.tasks').element as HTMLElement;
    const clearance = () =>
        header.style.getPropertyValue('--or3-pane-header-right-extra-clearance');
    expect(header.textContent).toBe('Task list');
    expect(clearance()).toBe('0px');
    panes.value.push({});
    await nextTick();
    expect(clearance()).toBe('2.25rem');
    wrapper.unmount();
});
