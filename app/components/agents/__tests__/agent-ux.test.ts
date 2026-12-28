import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import AgentAvatar from '../AgentAvatar.vue';

describe('agent feedback', () => {
    it('sleeps even if the last known state was working', async () => {
        const avatar = mount(AgentAvatar, { props: { agentKey: 'codex', mood: 'working' } });
        expect(avatar.attributes('data-mood')).toBe('working');
        await avatar.setProps({ sleeping: true });
        expect(avatar.attributes('data-mood')).toBeUndefined();
        expect(avatar.classes()).toContain('sleeping');
        avatar.unmount();
    });
});
