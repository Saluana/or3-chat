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

    it.each([
        ['hermes', 'Hermes', '50%'], ['codex', 'Codex', '0%'], ['openclaw', 'OpenClaw', '100%'],
    ])('identifies %s on a full avatar only', async (agentKey, title, position) => {
        const wrapper = mount(AgentAvatar, { props: { agentKey } });
        const badge = wrapper.get<HTMLElement>('.harness-badge');
        expect(badge.attributes('title')).toBe(title);
        const logo = badge.get<HTMLElement>('.harness-logo').element;
        expect(logo.style.backgroundPositionX).toBe(position);
        expect(logo.style.backgroundImage).toBe('');
        for (const size of ['sm', 'tab'] as const) {
            await wrapper.setProps({ size });
            expect(wrapper.find('.harness-badge').exists()).toBe(false);
        }
    });

    it.each(['simulated', 'unknown', 'constructor', '../codex'])('omits the badge for %s', agentKey => {
        const wrapper = mount(AgentAvatar, { props: { agentKey } });
        expect(wrapper.find('.harness-badge').exists()).toBe(false);
    });

    const picture = `data:image/png;base64,${'A'.repeat(200)}`;

    it('shows an agent’s own small picture, asleep too, and the bird when it turns out broken', async () => {
        const wrapper = mount(AgentAvatar, { props: { agentKey: 'openclaw', avatar: picture, sleeping: true } });
        expect(wrapper.get('img').attributes()).toMatchObject({ src: picture, alt: '' });
        expect(wrapper.find('.sleeping .dream').exists()).toBe(true);
        expect(wrapper.find('.bird').exists()).toBe(false);
        const badge = wrapper.get('.harness-badge').element;
        await wrapper.get('img').trigger('error');
        expect(wrapper.get('.harness-badge').element).toBe(badge);
        expect(wrapper.find('img').exists()).toBe(false);
        expect(wrapper.find('.bird').exists()).toBe(true);
        await wrapper.setProps({ avatar: picture + 'AAAA' });
        expect(wrapper.find('img').exists()).toBe(true);
    });

    it.each([
        'https://example.com/a.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,AAAA', 'data:image/png,AAAA',
        'data:image/png;base64,AA") url(https://example.com', `data:image/png;base64,${'A'.repeat(64 * 1024)}`, 'javascript:alert(1)',
    ])('keeps the bird for %.40s', avatar => {
        const wrapper = mount(AgentAvatar, { props: { agentKey: 'openclaw', avatar } });
        expect(wrapper.find('img').exists()).toBe(false);
        expect(wrapper.find('.bird').exists()).toBe(true);
    });
});
