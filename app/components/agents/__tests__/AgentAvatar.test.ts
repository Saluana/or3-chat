import { describe, expect, it } from 'vitest';
import { h } from 'vue';
import { mount } from '@vue/test-utils';
import AgentAvatar from '../AgentAvatar.vue';

describe('agent birds', () => {
    it('gives repeated appearances of one bird independent clocks that survive updates', async () => {
        const wrapper = mount({
            props: { sleeping: Boolean },
            render(this: { sleeping: boolean }) {
                return h('div', Array.from({ length: 5 }, (_, key) =>
                    h(AgentAvatar, { key, agentKey: 'codex', sleeping: this.sleeping, size: 'tab' })));
            },
        });
        const offsets = () => wrapper.findAll<HTMLElement>('.agent-avatar')
            .map(row => row.element.style.getPropertyValue('--offset'));
        const initial = offsets();
        expect(new Set(initial).size).toBe(5);
        expect(wrapper.find('.dream').exists()).toBe(false);
        await wrapper.setProps({ sleeping: true });
        expect(wrapper.findAll('.sleeping .dream')).toHaveLength(5);
        await wrapper.setProps({ sleeping: false });
        expect(wrapper.find('.dream').exists()).toBe(false);
        expect(offsets()).toEqual(initial);
        wrapper.unmount();
    });
});
