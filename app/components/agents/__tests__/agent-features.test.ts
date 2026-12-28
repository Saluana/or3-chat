import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import type { AgentQuestionField, DetectedAgentCard } from '~~/shared/agents/types';
import { THREAD, agentBinding, agentThread, approvalRequest, fakeConnector } from '~/composables/agents/__tests__/fake-connector';
import { AgentRequestError } from '~/composables/agents/agentTransport';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentThreadDialog } from '~/composables/agents/useAgentThreadDialog';
import AgentApprovalCard from '../AgentApprovalCard.vue';
import AgentChatSettingsView from '../AgentChatSettingsView.vue';
import AgentConnectCard from '../AgentConnectCard.vue';
import AgentConnectionBanner from '../AgentConnectionBanner.vue';
import ChatQueuedMessages from '~/components/chat/ChatQueuedMessages.vue';
import AgentThreadDialog from '../AgentThreadDialog.vue';

vi.mock('#imports', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/components/ui/AppModal.vue', () => ({
    default: { props: ['open', 'title'], template: '<section v-if="open"><h2>{{ title }}</h2><slot /><slot name="footer" /></section>' },
}));

enableAutoUnmount(afterEach);
afterEach(() => {
    setAgentSession(null);
    agentThreadDialog.value = null;
});

async function connect(binding = agentBinding(), thread = agentThread({ title: 'Budget', updatedAt: 5 })) {
    const connector = fakeConnector({ binding, threads: [thread] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    return { connector, session };
}

describe('question form', () => {
    const fields: AgentQuestionField[] = [
        { id: 'name', label: 'Project name', type: 'text', required: true, max: 20 },
        { id: 'port', label: 'Port', description: 'Above 1024', type: 'integer', required: true, min: 1025 },
        { id: 'tests', label: 'Add tests?', type: 'boolean', required: false },
        { id: 'colour', label: 'Colour', type: 'select', required: true, default: 'red',
            options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] },
        { id: 'days', label: 'Days', type: 'multiselect', required: false,
            options: Array.from({ length: 7 }, (_, day) => ({ value: `d${day}`, label: `Day ${day}` })) },
    ];
    const question = approvalRequest({
        kind: 'question', summary: 'A few details', form: fields,
        options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'or3-deny', label: 'Skip', kind: 'deny' }],
    });
    const open = () => mount(AgentApprovalCard, { attachTo: document.body, props: { approval: question, agentName: 'Codex' } });

    it('explains wrong answers beside each field, focuses the first, then sends typed values', async () => {
        const wrapper = open();
        await wrapper.get('form').trigger('submit');
        expect(wrapper.emitted('decide')).toBeUndefined();
        expect(wrapper.findAll('[role="alert"]').map(p => p.text())).toEqual(['Answer this question.', 'Answer this question.']);
        const name = wrapper.get('input');
        expect(document.activeElement).toBe(name.element);
        expect(name.attributes('aria-describedby')).toBe(wrapper.get('[role="alert"]').attributes('id'));
        await name.setValue('Shop');
        const port = wrapper.findAll('input')[1]!;
        await port.setValue('-');
        expect(port.element.value).toBe('-');
        expect(wrapper.get('[role="alert"]').text()).toBe('Enter a number.');
        await port.setValue('80');
        expect(wrapper.get('[role="alert"]').text()).toBe('Enter 1025 or more.');
        await port.setValue('3000');
        const press = (label: string) => wrapper.findAll('button').find(b => b.text() === label)!.trigger('click');
        await press('Blue');
        await press('No');
        expect(wrapper.findAll('button[data-many]')).toHaveLength(7);
        await press('Day 1');
        await press('Day 2');
        await wrapper.get('form').trigger('submit');
        await wrapper.get('form').trigger('submit');
        expect(wrapper.emitted('decide')).toEqual([
            ['submit', { name: 'Shop', port: 3000, tests: false, colour: 'blue', days: ['d1', 'd2'] }],
        ]);
    });

    it('can be skipped, warns about secrets behind the info button, and never looks like a permission', async () => {
        const wrapper = open();
        expect(wrapper.find('[data-decision]').exists()).toBe(false);
        expect(wrapper.classes()).toContain('approval--question');
        expect(wrapper.get('[aria-label="About your answers"]').element.parentElement!.getAttribute('text')).toContain('Don’t enter passwords');
        await wrapper.get('[data-skip]').trigger('click');
        expect(wrapper.emitted('decide')).toEqual([['or3-deny']]);
        await wrapper.setProps({ approval: { ...question, status: 'denied' } });
        expect(wrapper.text()).toContain('Skipped');
    });

    it('keeps what was typed when the connector refuses an answer', async () => {
        const wrapper = open();
        await wrapper.get('input').setValue('Shop');
        await wrapper.findAll('input')[1]!.setValue('3000');
        await wrapper.get('form').trigger('submit');
        await wrapper.setProps({ error: 'Check your answers and try again.' });
        expect(wrapper.get('input').element.value).toBe('Shop');
        await wrapper.get('form').trigger('submit');
        expect(wrapper.emitted('decide')).toHaveLength(2);
    });
});

describe('a quick question', () => {
    const color: AgentQuestionField = {
        id: 'color', label: 'Which color?', type: 'select', required: false,
        options: [{ value: 'Blue', label: 'Blue' }, { value: 'Red', label: 'Red' }],
    };
    const note: AgentQuestionField = { id: 'color_note', label: 'Additional answer or note', type: 'text', required: false, noteFor: 'color' };
    const open = (form: AgentQuestionField[], patch = {}) => mount(AgentApprovalCard, { attachTo: document.body, props: {
        agentName: 'Codex', approval: approvalRequest({
            kind: 'question', summary: 'Which color?', form, detached: true, expiresAt: Date.now() + 7 * 24 * 60 * 60_000,
            options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'or3-deny', label: 'Skip', kind: 'deny' }], ...patch,
        }),
    } });
    const press = (wrapper: ReturnType<typeof open>, label: string) =>
        wrapper.findAll('button').find(b => b.text() === label)!.trigger('click');

    it('takes one tap, asks once, and has no clock', async () => {
        const wrapper = open([color]);
        expect(wrapper.text().match(/Which color\?/g)).toHaveLength(1);
        expect(wrapper.text()).not.toMatch(/Expires|optional/);
        expect(wrapper.find('[data-answer]').exists()).toBe(false);
        const hint = wrapper.get('.question__hint');
        expect(hint.text()).toContain('sends your answer');
        expect(wrapper.get('fieldset').attributes('aria-describedby')).toBe(hint.attributes('id'));
        expect(wrapper.get('.question__choice').attributes('aria-pressed')).toBeUndefined();
        await press(wrapper, 'Red');
        expect(wrapper.emitted('decide')).toEqual([['submit', { color: 'Red' }]]);
        const urgent = open([color], { expiresAt: Date.now() + 60_000 });
        expect(urgent.text()).toContain('Expires in');
    });

    it('shows what a choice means, and ignores a tap meant for what was there before', async () => {
        const wrapper = open([{ ...color, options: [{ value: 'Red', label: 'Red', description: 'Matches the brand' }] }]);
        const choice = wrapper.get('.question__choice');
        expect(choice.text()).toContain('Matches the brand');
        const tap = () => choice.element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        tap();
        expect(wrapper.emitted('decide')).toBeUndefined();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600);
        tap();
        expect(wrapper.emitted('decide')).toHaveLength(1);
        vi.mocked(Date.now).mockRestore();
    });

    it('takes the owner’s own words, and asks for something before sending', async () => {
        const wrapper = open([color, note]);
        expect(wrapper.text()).not.toContain('Additional answer or note');
        await wrapper.get('form').trigger('submit');
        expect(wrapper.get('[role="alert"]').text()).toBe('Choose or write an answer.');
        await wrapper.get('input').setValue('Teal');
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        expect(wrapper.text()).not.toContain('sends your answer');
        expect(wrapper.get('.question__choice').attributes('aria-pressed')).toBe('false');
        // With words already written, a choice adds to them instead of sending.
        await press(wrapper, 'Blue');
        expect(wrapper.emitted('decide')).toBeUndefined();
        await press(wrapper, 'Blue');
        await wrapper.get('form').trigger('submit');
        expect(wrapper.emitted('decide')).toEqual([['submit', { color_note: 'Teal' }]]);
    });

    it('offers a written alternative below the presets only when the agent accepts it', async () => {
        expect(open([color]).find('input').exists()).toBe(false);
        const wrapper = open([{ ...color, required: true }, note]);
        expect(wrapper.findAll('.question__field button, .question__field input').map(node => node.text() || node.attributes('aria-label')))
            .toEqual(['Blue', 'Red', 'Your own answer to: Which color?', 'Send answer']);
        const send = wrapper.get('[data-answer]');
        expect(send.attributes('disabled')).toBeDefined();
        await wrapper.get('input').setValue('   ');
        expect(send.attributes('disabled')).toBeDefined();
        await wrapper.get('input').setValue('Sea green');
        expect(send.attributes('disabled')).toBeUndefined();
        await wrapper.get('form').trigger('submit');
        expect(wrapper.emitted('decide')).toEqual([['submit', { color_note: 'Sea green' }]]);
    });
});

describe('chat folder', () => {
    const settings = () => mount(AgentChatSettingsView, { props: { threadId: THREAD }, global: { stubs: { USwitch: true } } });

    it('shows one line, and offers a change only before the agent has started', async () => {
        const { session } = await connect();
        const wrapper = settings();
        expect(wrapper.get('[data-folder]').text()).toContain('OR3 folder');
        expect(wrapper.find('[data-folder-choose]').exists()).toBe(true);
        expect(wrapper.find('[data-folder-default]').exists()).toBe(false);
        session.state.threads[0]!.workingDirectory = {
            path: '/Users/x/my site', isDefaultSafeDir: false, hostConfirmed: true, accessScopeLabel: '',
        };
        session.state.threads[0]!.remoteSessionId = 'remote';
        await flushPromises();
        expect(wrapper.get('.agent-settings__value').text()).toBe('my site');
        expect(wrapper.get('.agent-settings__value').attributes('title')).toBe('/Users/x/my site');
        expect(wrapper.find('[data-folder-choose]').exists()).toBe(false);
    });

    it('gives the terminal command where no picker can open', async () => {
        const { connector } = await connect();
        connector.on(`POST /api/threads/${THREAD}/folder`, () => { throw new AgentRequestError(409, 'folder_dialog_unavailable'); });
        const wrapper = settings();
        await wrapper.get('[data-folder-choose]').trigger('click');
        await flushPromises();
        expect(wrapper.get('.agent-command__text').text()).toBe('or3-agent-connector folder PATH');
    });
});

describe('rename and delete dialogs', () => {
    const dialog = async (kind: 'rename' | 'delete') => {
        const wrapper = mount(AgentThreadDialog);
        agentThreadDialog.value = { kind, threadId: THREAD };
        await flushPromises();
        return wrapper;
    };

    it('keeps a failed rename next to the editable title and clears it on retry', async () => {
        const { connector } = await connect();
        const wrapper = await dialog('rename');
        const route = `PATCH /api/threads/${THREAD}`;
        const input = wrapper.get('[aria-label="Chat title"]');
        expect(input.attributes('maxlength')).toBe('120');
        connector.on(route, () => { throw new AgentRequestError(502); });
        const save = wrapper.findAll('button').find(button => button.text() === 'Save')!;
        await save.trigger('click');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t rename');
        expect(input.attributes('aria-describedby')).toBe(wrapper.get('[role=alert]').attributes('id'));
        connector.on(route, () => ({ thread: agentThread({ title: 'Budget', titleLocked: true }) }));
        await save.trigger('click');
        await flushPromises();
        expect(agentThreadDialog.value).toBeNull();
    });

    it('says plainly when the agent keeps its copy, and offers no checkbox', async () => {
        const { connector } = await connect();
        const wrapper = await dialog('delete');
        expect(wrapper.text()).toContain('“Budget” and its messages will be permanently deleted from OR3. Hermes keeps its own copy.');
        expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
        await wrapper.get('[data-confirm-delete]').trigger('click');
        await flushPromises();
        expect(connector.calls.at(-1)!.body).not.toHaveProperty('deleteAgentCopy');
        expect(agentThreadDialog.value).toBeNull();
    });

    it('leaves the agent’s copy alone unless the owner asks, and stays open on failure', async () => {
        const binding = agentBinding({ displayName: 'Codex' });
        binding.capabilities.sessionDelete = true;
        const { connector } = await connect(binding);
        const wrapper = await dialog('delete');
        const box = wrapper.get<HTMLInputElement>('input[type="checkbox"]');
        expect(box.element.checked).toBe(false);
        await box.setValue(true);
        connector.on(`DELETE /api/threads/${THREAD}`, () => { throw new AgentRequestError(502, 'agent_error'); });
        await wrapper.get('[data-confirm-delete]').trigger('click');
        await flushPromises();
        expect(connector.calls.at(-1)!.body).toMatchObject({ deleteAgentCopy: true });
        expect(wrapper.get('[role="alert"]').text()).toBe('Couldn’t delete Codex’s copy, so this chat was kept.');
    });

    it('opens from chat settings', async () => {
        await connect();
        const wrapper = mount(AgentChatSettingsView, { props: { threadId: THREAD }, global: { stubs: { USwitch: true } } });
        await wrapper.get('[data-rename-chat]').trigger('click');
        expect(agentThreadDialog.value).toEqual({ kind: 'rename', threadId: THREAD });
        expect(wrapper.emitted('close')).toHaveLength(1);
        await wrapper.get('[data-delete-chat]').trigger('click');
        expect(agentThreadDialog.value).toEqual({ kind: 'delete', threadId: THREAD });
    });
});

describe('queued messages', () => {
    it('locks only the row being edited unless the whole queue is unavailable', async () => {
        const items = ['first', 'second'].map(id => ({ id, text: id, fileNames: [], state: 'held' as const }));
        const wrapper = mount(ChatQueuedMessages, { props: { items, isChanging: id => id === 'first' } });
        const disabled = () => wrapper.findAll('button:disabled').length;
        expect(disabled()).toBe(3);
        expect(wrapper.findAll('li')[1]!.find('button:disabled').exists()).toBe(false);
        await wrapper.setProps({ busy: true });
        expect(disabled()).toBe(6);
        await wrapper.setProps({ busy: false, isChanging: () => false });
        expect(disabled()).toBe(0);
    });

    it('offers Send only for a message that waits on the owner', async () => {
        const item = { text: 'Two\nlines', fileNames: [] };
        const wrapper = mount(ChatQueuedMessages, { props: { items: [
            { ...item, id: 'a', state: 'waiting' as const }, { ...item, id: 'b', state: 'held' as const }, { ...item, id: 'c', state: 'unsure' as const },
        ] } });
        expect(wrapper.findAll('.agent-queue__text')[0]!.text()).toBe('Two lines');
        const sends = wrapper.findAll('[data-queue-send]');
        expect(sends.map(b => b.text())).toEqual(['', '']);
        expect(sends[0]!.attributes('aria-label')).toBe('Send queued message');
        expect(wrapper.get('[data-status="held"] > .agent-queue__icon').attributes('data-name')).toBe('glyph.pause');
        expect(wrapper.get('[data-status="unsure"] > .agent-queue__icon').attributes('data-name')).toBe('ui.warning');
        expect(wrapper.find('[data-status="held"] .agent-queue__status').exists()).toBe(false);
        expect(wrapper.get('[data-status="unsure"] .agent-queue__status').text()).toBe('May have been sent');
        expect(wrapper.get('[data-status="unsure"] [data-queue-send]').attributes('aria-label')).toBe('Send again');
        expect(wrapper.text()).toContain('May have been sent');
        await wrapper.findAll('[data-queue-send]')[0]!.trigger('click');
        await wrapper.findAll('[aria-label="Edit queued message"]')[0]!.trigger('click');
        await wrapper.findAll('[aria-label="Remove queued message"]')[2]!.trigger('click');
        expect([wrapper.emitted('send'), wrapper.emitted('edit'), wrapper.emitted('remove')]).toEqual([[['b']], [['a']], [['c']]]);
        await wrapper.setProps({ items: [{ id: 'd', state: 'sending', text: '> Which size?\n\nLarge', fileNames: ['a.png', 'b.png'] }] });
        expect(wrapper.get('.agent-queue__text').text()).toBe('Large');
        expect(wrapper.get('.agent-queue__files').text()).toContain('2');
        expect(wrapper.findAll('button')).toHaveLength(0);
    });
});

describe('sign-in', () => {
    const action = { kind: 'sign_in' as const, label: 'Sign in with Codex', instructions: 'Then return.', displayCommand: 'codex login', requiresConfirmation: true };
    const card = (patch = {}) => ({
        agentKey: 'codex', profileId: 'default', displayName: 'Codex', hostName: 'Mac', status: 'missing_prerequisite',
        workingDirectory: agentBinding().workingDirectory, recoveryAction: { ...action, ...patch },
    }) as DetectedAgentCard;
    const mountCard = (props: object) => mount(AgentConnectCard, { props: { card: card({ methodId: 'chat-gpt' }), userEnabled: true, ...props }, global: { stubs: { USwitch: true } } });

    it('starts and cancels a sign-in on the card, or shows the command where only that works', async () => {
        const wrapper = mountCard({});
        await wrapper.get('[data-sign-in]').trigger('click');
        await wrapper.setProps({ signingIn: true });
        await wrapper.get('[data-cancel-sign-in]').trigger('click');
        expect([wrapper.emitted('sign-in'), wrapper.emitted('cancel-sign-in')]).toEqual([[[]], [[]]]);
        for (const props of [{ manualSignIn: true }, { card: card() }]) {
            const manual = mountCard(props);
            if (!props.manualSignIn) await manual.get('[data-setup]').trigger('click');
            expect(manual.find('[data-sign-in]').exists()).toBe(false);
            expect(manual.get('.agent-command__text').text()).toBe('codex login');
            expect(manual.text()).toContain('Check again');
        }
    });

    it('shows the exact command and a check in the chat, or one Sign in button', async () => {
        const banner = (state: object) => mount(AgentConnectionBanner, { props: { state: { kind: 'sign_in', ...state } as never, agentName: 'Hermes', hostName: 'Mac' } });
        const command = banner({ command: 'hermes model' });
        expect(command.get('.agent-command__text').text()).toBe('hermes model');
        await command.findAll('button').find(b => b.text() === 'Check again')!.trigger('click');
        expect(command.emitted('reconnect')).toHaveLength(1);
        const direct = banner({});
        await direct.findAll('button').find(b => b.text() === 'Sign in')!.trigger('click');
        expect(direct.emitted('sign-in')).toHaveLength(1);
        const busy = banner({ signingIn: true });
        await busy.findAll('button').find(b => b.text() === 'Cancel')!.trigger('click');
        expect(busy.emitted('cancel-sign-in')).toHaveLength(1);
    });
});
