import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createAgentSession, setAgentSession } from '../../../composables/agents/useAgentSession';
import { THREAD, agentThread, fakeConnector } from '../../../composables/agents/__tests__/fake-connector';
import { agentCommandWarning } from '../../../../shared/agents/commands';
import AgentPermissionSelector from '../AgentPermissionSelector.vue';
import AgentModelSelector from '../AgentModelSelector.vue';
import LinkedPinInput from '../link/LinkedPinInput.vue';
import AgentCommandMenu from '../AgentCommandMenu.vue';
import AgentCommand from '../AgentCommand.vue';
import AgentToolActivity from '../AgentToolActivity.vue';

vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
enableAutoUnmount(afterEach);
afterEach(() => setAgentSession(null));

it('explains how to copy a command when clipboard access is denied and clears the error on retry', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
        const wrapper = mount(AgentCommand, {
            props: { command: 'codex login' },
            global: { stubs: { UButton: { template: '<button />' } } },
        });
        await wrapper.get('button').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role="status"]').text()).toContain('copy it manually');
        await wrapper.get('button').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role="status"]').text()).toBe('Copied');
    } finally { vi.unstubAllGlobals(); }
});

it('ignores an earlier clipboard failure after a successful retry or a new command', async () => {
    let fail!: () => void;
    const writeText = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => {
        fail = () => reject(new Error('denied'));
    })).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
        const wrapper = mount(AgentCommand, {
            props: { command: 'codex login' },
            global: { stubs: { UButton: { template: '<button />' } } },
        });
        await wrapper.get('button').trigger('click');
        await wrapper.get('button').trigger('click');
        fail();
        await flushPromises();
        expect(wrapper.get('[role="status"]').text()).toBe('Copied');
        await wrapper.setProps({ command: 'other command' });
        expect(wrapper.get('[role="status"]').text()).toBe('');
    } finally { vi.unstubAllGlobals(); }
});

describe('Native agent controls', () => {
    it('keeps a command selectable when copying is unavailable and clears feedback for a new command', async () => {
        const writeText = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        try {
            const wrapper = mount(AgentCommand, { props: { command: 'codex login' } });
            await wrapper.get('button').trigger('click');
            await flushPromises();
            expect(wrapper.get('code').text()).toBe('codex login');
            expect(wrapper.get('[role=status]').text()).toContain('Select the command');
            await wrapper.setProps({ command: 'hermes model' });
            expect(wrapper.get('[role=status]').text()).toBe('');
            await wrapper.get('button').trigger('click');
            await flushPromises();
            expect(writeText).toHaveBeenLastCalledWith('hermes model');
            expect(wrapper.get('[role=status]').text()).toBe('Copied');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('filters and inserts a command without executing it', async () => {
        const wrapper = mount(AgentCommandMenu, {
            props: { text: '/usa', focused: true, agent: 'Hermes', commands: [
                { name: 'status', description: 'Model info' },
                { name: 'usage', description: 'Token counts' },
            ] },
            global: { stubs: { UIcon: true } },
        });
        expect(wrapper.findAll('[role=option]')).toHaveLength(1);
        await wrapper.get('[role=option]').trigger('click');
        expect(wrapper.emitted('choose')).toEqual([['/usage ']]);
        await wrapper.setProps({ text: '/usage ' });
        expect(wrapper.find('[role=listbox]').exists()).toBe(false);
        expect(agentCommandWarning('reset', false)).toBeTruthy();
        expect(agentCommandWarning('status', false)).toBeUndefined();
    });
    it('changes edit permissions only after review and forks without replacing the original', async () => {
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        const catalog = {
            models: [], canFork: true,
            permission: { current: 'ask', options: [
                { id: 'ask', label: 'Default' }, { id: 'session', label: 'Allow edits', description: 'Allow session edits' },
            ] },
        };
        session.state.modelCatalogs[THREAD] = catalog;
        session.state.threads[0]!.workingDirectory = {
            path: '/Users/x/notes', isDefaultSafeDir: false, hostConfirmed: true, accessScopeLabel: 'Notes',
        };
        const wrapper = mount(AgentPermissionSelector, {
            attachTo: document.body,
            props: { threadId: THREAD },
            global: { stubs: {
                UPopover: { template: '<div><slot/><slot name="content"/></div>' },
                UIcon: true, UButton: { template: '<button><slot/></button>' },
            } },
        });
        const route = '/api/threads/' + THREAD;
        connector.on('POST ' + route + '/permission', () => ({ ...catalog, permission: { ...catalog.permission, current: 'session' } }));
        await wrapper.get('button[aria-pressed=false]').trigger('click');
        expect(wrapper.text()).toContain('Allow session edits');
        expect(wrapper.text()).toContain('/Users/x/notes');
        expect(wrapper.text()).not.toContain(session.state.bindings[0]!.workingDirectory.path);
        expect(document.activeElement).toBe(wrapper.get('[data-cancel]').element);
        await wrapper.get('[data-cancel]').trigger('keydown', { key: 'Escape' });
        expect(document.activeElement).toBe(wrapper.get('button[aria-pressed=false]').element);
        await wrapper.get('button[aria-pressed=false]').trigger('click');
        expect(connector.calls.some(c => c.method === 'POST')).toBe(false);
        await wrapper.get('button:last-child').trigger('click');
        await flushPromises();
        expect(connector.calls.at(-1)?.body).toMatchObject({ permissionId: 'session', confirmed: true });
        expect(session.state.modelCatalogs[THREAD]?.permission?.current).toBe('session');
        connector.on('POST ' + route + '/fork', () => ({ thread: agentThread({ id: 'or3-agent-branch' }) }));
        expect(await session.forkThread(THREAD)).toMatchObject({ ok: true, threadId: 'or3-agent-branch' });
        expect(session.state.threads.map(thread => thread.id)).toEqual(['or3-agent-branch', THREAD]);
    });
    it('searches all models from the top and keeps the effort choices available for empty results', async () => {
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        const catalog = {
            models: Array.from({ length: 12 }, (_, i) => ({ id: String(i), label: 'Model ' + i })),
            currentModelId: '11',
            effort: { current: 'low', options: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] },
        };
        connector.on('POST /api/threads/' + THREAD + '/models', () => catalog);
        const wrapper = mount(AgentModelSelector, {
            props: { threadId: THREAD, sending: false },
            global: { stubs: { UPopover: { template: '<div><slot/><slot name="content"/></div>' } } },
        });
        await flushPromises();
        const list = wrapper.get('.choices button').element.parentElement!;
        list.scrollTop = 150;
        const search = wrapper.get('input[type=search]');
        await search.setValue('Model 0');
        expect(list.scrollTop).toBe(0);
        expect(wrapper.findAll('.choices button').map(button => button.text())).toEqual(['Model 0']);
        await search.setValue('missing');
        expect(wrapper.get('[role=status]').text()).toBe('No matching models');
        expect(wrapper.findAll('.levels button')).toHaveLength(2);
        await search.setValue('');
        expect(wrapper.get('.choices [aria-pressed=true]').text()).toBe('Model 11');
    });

    it('shows a new effort level at once, and puts the old one back when the agent refuses', async () => {
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        const catalog = { models: [{ id: 'a', label: 'Model A' }], currentModelId: 'a', effort: { current: 'low', options: [
            { id: 'low', label: 'low' }, { id: 'high', label: 'high' },
        ] } };
        const route = 'POST /api/threads/' + THREAD + '/models';
        connector.on(route, () => catalog);
        const wrapper = mount(AgentModelSelector, {
            props: { threadId: THREAD, sending: false },
            global: { stubs: { UPopover: { template: '<div><slot/><slot name="content"/></div>' }, UIcon: true, UButton: true } },
        });
        await flushPromises();
        const shown = () => wrapper.get('[data-agent-model]').attributes('title');
        expect(shown()).toBe('Model A · Low');
        let refuse!: () => void;
        connector.on(route, () => new Promise((_, reject) => { refuse = () => reject(new Error('no')); }));
        await wrapper.findAll('.levels button')[1]!.trigger('click');
        expect(shown()).toBe('Model A · High');
        connector.on(route, () => catalog);
        refuse();
        await flushPromises();
        expect(shown()).toBe('Model A · Low');
    });
    it('distinguishes a successful handoff from a completed child', () => {
        const wrapper = mount(AgentToolActivity, {
            props: { active: false, awaitingDecision: false, calls: [{
                seq: 1, toolName: 'delegation', summary: 'Check totals', status: 'completed',
                toolCallId: 'delegate-1', subagent: { id: 'a', name: 'Delegated task' },
            }] },
            global: { stubs: { UIcon: true, ToolCallIndicator: { template: '<div><slot/></div>' } } },
        });
        expect(wrapper.text()).toContain('Check totals');
        expect(wrapper.text()).toContain('Delegated');
        expect(wrapper.text()).not.toContain('Completed');
    });
    it('groups a child tool when its subagent arrives after the tool', async () => {
        const subagent = { name: 'Verifier', id: 'a' };
        const child = { seq: 1, toolName: 'read', summary: 'Read notes', status: 'completed' as const,
            toolCallId: 'a:read', parentToolCallId: 'subagent:a', subagent };
        const wrapper = mount(AgentToolActivity, {
            props: { calls: [child], active: true, awaitingDecision: false, steps: [{ content: 'Verify files', status: 'in_progress' }] },
            global: { stubs: { UIcon: true } },
        });
        expect(wrapper.text()).toContain('Read notes');
        await wrapper.setProps({ calls: [child, {
            seq: 2, toolName: 'subagent', summary: 'Check count', status: 'running', toolCallId: 'subagent:a', subagent,
        }] });
        expect(wrapper.get('details summary').text()).toContain('0 of 1 step complete · Subagents');
        expect(wrapper.get('details details summary').text()).toContain('Verifier');
        expect(wrapper.findAll('details[open]')).toHaveLength(0);
        expect(wrapper.get('ol').text()).toContain('Verify files');
        expect(wrapper.get('details').text()).toContain('Read notes');
        const disclosure = wrapper.get('details').element as HTMLDetailsElement;
        disclosure.open = true;
        await wrapper.setProps({
            active: false, startedAt: 1_000, steps: [{ content: 'Verify files', status: 'completed' }],
            calls: [{ ...child, timestamp: 64_000 }, { ...child, toolCallId: 'b', toolName: 'search', status: 'denied', timestamp: 31_000 }],
        });
        expect(disclosure.open).toBe(true);
        expect(wrapper.get('details summary').text()).toContain('Completed 1 step · 1 incomplete · 1 read · 1 search · 1m 3s');
    });
});

it('keeps the hidden PIN cursor on the highlighted box after a tap or arrow key', async () => {
    const wrapper = mount(LinkedPinInput, { props: { label: 'PIN' } });
    const field = wrapper.get('input');
    await field.setValue('1234');
    for (const event of ['click', 'keyup']) {
        field.element.setSelectionRange(3, 3);
        await field.trigger(event);
        expect(field.element.selectionStart).toBe(4);
    }
    field.element.select();
    await field.trigger('keyup');
    expect(field.element.selectionStart).toBe(0);
    await field.setValue('654 321');
    expect(wrapper.emitted('complete')).toEqual([['654321']]);
});
