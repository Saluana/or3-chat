import { defineComponent, h, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { useSidebarActionMenu } from '../useSidebarActionMenu';

const active = ref<string | null>(null);
vi.mock('#imports', () => ({ useState: () => active }));

it('keeps the next row open after a late close or disposal of the previous row', async () => {
    const showFirst = ref(true);
    const menus: ReturnType<typeof useSidebarActionMenu>[] = [];
    const Row = defineComponent({
        setup() { menus.push(useSidebarActionMenu()); return () => h('button'); },
    });
    const list = mount(defineComponent({
        setup: () => () => h('div', [showFirst.value && h(Row, { key: 'first' }), h(Row, { key: 'second' })]),
    }));
    const [first, second] = menus;
    first!.value = true;
    second!.value = true;
    expect(first!.value).toBe(false);
    first!.value = false;
    showFirst.value = false;
    await list.vm.$nextTick();
    expect(second!.value).toBe(true);
    list.unmount();
    expect(active.value).toBeNull();
});
