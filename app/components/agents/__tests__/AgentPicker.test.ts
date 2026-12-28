/** Starting an agent chat from the "+" menus. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { computed, ref } from 'vue';
import AgentCreateItem from '../AgentCreateItem.vue';
import AgentPicker from '../AgentPicker.vue';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';

const connected = ref([agentBinding()]);
const viewOnly = ref(false);
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ connected }) }));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => computed(() => viewOnly.value) }));
vi.mock('~/components/ui/ResponsiveSettingsSurface.vue', () => ({
    default: { props: ['open'], template: '<div v-if="open" data-sheet><slot name="content" /></div>' },
}));

const hermes = agentBinding();
const codex = agentBinding({ id: 'binding-2', agentKey: 'codex', displayName: 'Codex', profileId: 'work' });
const UDropdownMenu = { name: 'UDropdownMenu', props: ['open', 'items', 'content'], template: '<div />' };
const global = { stubs: { UIcon: true, AgentAvatar: true, UDropdownMenu } };

enableAutoUnmount(afterEach);
beforeEach(() => {
    connected.value = [hermes, codex];
    viewOnly.value = false;
});

describe.each([['desktop', false], ['phone', true]] as const)('the agent row on %s', (_, compact) => {
    const row = () => mount(AgentCreateItem, { props: { compact, itemProps: { id: 'agents' } }, global });

    it('starts the only agent directly', async () => {
        connected.value = [codex];
        const wrapper = row();
        expect(wrapper.text()).toBe('Codex · work');
        expect(wrapper.attributes('aria-haspopup')).toBeUndefined();
        await wrapper.trigger('click');
        expect(wrapper.emitted('select')).toEqual([['binding-2']]);
        expect(wrapper.emitted('choose')).toBeUndefined();
    });

    it('asks which agent when there are several', async () => {
        const wrapper = row();
        expect(wrapper.text()).toBe('Agents');
        await wrapper.trigger('click');
        expect(wrapper.emitted('choose')).toHaveLength(1);
        expect(wrapper.emitted('select')).toBeUndefined();
    });

    it('is absent without an agent or with view-only access', () => {
        viewOnly.value = true;
        expect(row().find('button').exists()).toBe(false);
        viewOnly.value = false;
        connected.value = [];
        expect(row().find('button').exists()).toBe(false);
    });
});

describe('AgentPicker', () => {
    const preview = 'GET /api/threads/' + THREAD + '/messages?preview=1';
    async function connect() {
        const connector = fakeConnector({ threads: [agentThread({ title: 'Trip', updatedAt: 3 })] });
        connector.on(preview, () => ({ preview: '**Saved** flight.txt' }));
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        session.state.bindings = [hermes, codex];
        return { session, connector, reads: () => connector.calls.filter(c => c.path.includes('preview=1')).length };
    }
    afterEach(() => setAgentSession(null));

    it('keeps a way out on a phone if every agent goes offline', async () => {
        await connect();
        const wrapper = mount(AgentPicker, { props: { open: true, mobile: true }, global });
        connected.value = [];
        await flushPromises();
        expect(wrapper.get('[role="status"]').text()).toBe('No agents online');
        expect(wrapper.find('[data-create-agent]').exists()).toBe(false);
        await wrapper.get('[aria-label="Close"]').trigger('click');
        expect(wrapper.emitted('update:open')).toEqual([[false]]);
    });

    it('shows each agent as the sidebar does, reading previews only once opened', async () => {
        const { reads, session } = await connect();
        // This row starts a new chat, so it must not invite the user to review an existing chat.
        session.state.approvals.push(approvalRequest());
        const wrapper = mount(AgentPicker, { props: { open: false, mobile: true }, global });
        await flushPromises();
        expect(reads()).toBe(0);
        await wrapper.setProps({ open: true });
        await flushPromises();
        expect(reads()).toBe(1);
        expect(wrapper.findAll('.agent-identity__preview').map(line => line.text())).toEqual(['Saved flight.txt', 'Start a chat']);
    });

    it('lists agents in a sheet on phones and closes on a choice', async () => {
        await connect();
        const wrapper = mount(AgentPicker, { props: { open: true, mobile: true }, global });
        const rows = wrapper.findAll('[data-create-agent]');
        expect(rows.map(row => row.get('.agent-identity__name').text())).toEqual(['Hermes', 'Codex · work']);
        await rows[1]!.trigger('click');
        expect(wrapper.emitted('select')).toEqual([['binding-2']]);
        expect(wrapper.emitted('update:open')).toEqual([[false]]);
    });

    it('returns to "+" when dismissed, but leaves the cursor to a chat it started', async () => {
        await connect();
        const reference = document.createElement('div');
        reference.innerHTML = '<button>+</button>';
        document.body.append(reference);
        const plus = reference.querySelector('button')!;
        const wrapper = mount(AgentPicker, { props: { open: true, reference }, global });
        const menu = wrapper.getComponent(UDropdownMenu);
        const close = () => menu.props('content').onCloseAutoFocus(new Event('close', { cancelable: true }));
        close();
        expect(document.activeElement).toBe(plus);
        plus.blur();
        // The heading and the agents share a group, which is what names them for a screen reader.
        const [[heading, first]] = menu.props('items');
        expect(heading.label).toBe('New chat with');
        first.onSelect();
        close();
        expect(wrapper.emitted('select')).toEqual([['binding-1']]);
        expect(document.activeElement).not.toBe(plus);
        reference.remove();
    });
});
