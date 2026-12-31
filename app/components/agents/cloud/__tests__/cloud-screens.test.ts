import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { isMobile } from '~/state/global';
import { cloudAgentRow, fakeCloud, refuse } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { setCloudAgents, startWriting } from '~/composables/agents/cloud/useCloudAgents';
import { toolFilters } from '~/composables/agents/cloud/toolFilters';
import museLogo from '~/assets/agent-muse.svg?inline';
import CloudAgentAdd from '../CloudAgentAdd.vue';
import CloudAgentDialog from '../CloudAgentDialog.vue';
import CloudAgentDetails from '../CloudAgentDetails.vue';
import CloudAgentRows from '../CloudAgentRows.vue';
import CloudAgentSetup from '../CloudAgentSetup.vue';
import CloudChatPane from '../CloudChatPane.vue';

vi.unmock('or3-scroll');
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ({ value: name }) }));
vi.mock('~/components/chat/ChatMessage.vue', () => ({
    default: { props: ['agent', 'message'], template: '<span>{{ message.text || (message.pending ? "…" : "") }}<slot name="agent-receipt" /></span>' },
}));

const UButton = {
    props: ['loading', 'disabled'],
    template: '<button :disabled="disabled || undefined"><slot /></button>',
};
const UInput = {
    props: ['modelValue'], emits: ['update:modelValue'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
};
const UPopover = {
    data: () => ({ open: false }),
    template: '<div><span @click="open = true"><slot /></span><slot v-if="open" name="content" /></div>',
};
const global = { stubs: { DesktopAccountItem: true, UPopover, UFieldGroup: { template: '<div><slot /></div>' }, AgentAvatar: true, UIcon: true, AppModal: { props: ['title'], template: '<div role="dialog" :aria-label="title"><slot name="title" /><slot /></div>' }, UButton, UInput } };

enableAutoUnmount(afterEach);
beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!;
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
        return this.classList.contains('or3-scroll') ? 800 : clientHeight.call(this);
    });
});
afterEach(() => {
    isMobile.value = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
    setCloudAgents(null);
    startWriting.value = undefined;
});

async function start(options: Parameters<typeof fakeCloud>[0] = {}) {
    const fake = fakeCloud(options);
    const cloud = fake.open();
    setCloudAgents(cloud);
    await cloud.load();
    return { ...fake, cloud };
}
async function pane() {
    const wrapper = mount(CloudChatPane, { attachTo: document.body, props: { recordId: 'grok-1', paneId: 'pane' }, global });
    await flushPromises();
    return wrapper;
}
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises(); };

describe('setting up a cloud agent', () => {
    const step = (w: ReturnType<typeof mount>) => w.get('.cloud-setup').attributes('data-step');

    it('offers setup instructions without creating cloud invitations on a local Mac', async () => {
        await start({ agents: [] });
        const wrapper = mount(CloudAgentAdd, { props: { active: false, localMac: true }, global, attachTo: document.body });
        expect(wrapper.findAll('[data-provider]').map(r => r.attributes('data-provider'))).toEqual(['chatgpt', 'muse', 'grok']);
        expect(wrapper.find('agent-avatar-stub').exists()).toBe(false);
        expect(wrapper.get('[data-provider-logo="chatgpt"] u-icon-stub').attributes('name')).toBe('i-simple-icons-openai');
        expect(wrapper.get('[data-provider-logo="muse"] img').attributes('src')).toBe(museLogo);
        expect(wrapper.find('[data-provider-logo="grok"] svg.grok-bot path').exists()).toBe(true);
        for (const provider of ['chatgpt', 'muse', 'grok']) {
            const name = provider === 'grok' ? 'Grok Bot' : provider === 'muse' ? 'Muse' : 'ChatGPT Dot';
            expect(wrapper.get(`[data-provider="${provider}"]`).attributes('aria-label')).toBe('Set up ' + name);
            await wrapper.get(`[data-provider="${provider}"]`).trigger('click');
            await wrapper.setProps({ active: true });
            expect(wrapper.get('[data-cloud-intro] h3').text()).toBe('Connect ' + name);
            expect(wrapper.findAll('[data-cloud-intro] li')).toHaveLength(3);
            expect(wrapper.get('desktop-account-item-stub').attributes()).toHaveProperty('primary');
            expect(wrapper.get('[data-cloud-intro]').text()).toContain(provider === 'grok' ? 'custom connector' : provider === 'muse' ? 'Paste the setup prompt' : 'ChatGPT Plugins');
            expect(wrapper.findComponent(CloudAgentSetup).exists()).toBe(false);
            await wrapper.get('[data-back-agents]').trigger('click');
            await wrapper.setProps({ active: false });
            expect(document.activeElement).toBe(wrapper.get(`[data-provider="${provider}"]`).element);
        }
        wrapper.unmount();
    });

    it('goes one step at a time, with one main button at most, from the invitation to the answer', async () => {
        const { server, cloud } = await start({ agents: [] });
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'grok' as const, 'onUpdate:agentId': (agentId?: string) => wrapper.setProps({ agentId }) }, attachTo: document.body, global });
        const one = () => expect(wrapper.findAll('[data-primary]').length).toBeLessThanOrEqual(1);
        expect(wrapper.text()).toContain('go to Grok’s service');
        expect(wrapper.text()).toContain('can’t see anything else in OR3');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(step(wrapper)).toBe('code'); one();
        for (const value of ['https://or3.example.test/api/mcp', 'or3-grok', 'CODE-XYZ1']) expect(wrapper.text()).toContain(value);
        expect(wrapper.get('[role=status].cloud-setup__waiting').text()).toContain('Waiting for Grok to sign in');

        const id = server.agents[0]!.id;
        server.setAgent(id, { status: 'confirm', challenge: '482137' });
        await tick(3000);
        expect(step(wrapper)).toBe('compare'); one();
        expect(document.activeElement?.textContent).toBe('Is this your Grok?');
        expect(wrapper.get('.cloud-setup__challenge').text()).toBe('482 137');
        await wrapper.get('[data-primary]').trigger('click');
        await flushPromises();
        expect(step(wrapper)).toBe('routine'); one();
        expect(wrapper.get('[data-primary]').attributes('disabled')).toBeDefined();
        const [url, key] = wrapper.findAll('input');
        expect(key!.attributes('type')).toBe('password');
        await url!.setValue('https://routine.example.test/x');
        await key!.setValue('made-up-key');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(step(wrapper)).toBe('test'); one();
        expect(wrapper.html()).not.toContain('made-up-key');
        await tick(61_000);
        expect(wrapper.get('[data-primary]').text()).toBe('Check again');

        server.setAgent(id, { status: 'active' });
        await wrapper.get('[data-primary]').trigger('click');
        await flushPromises();
        expect(step(wrapper)).toBe('done'); one();
        await wrapper.get('[data-primary]').trigger('click');
        expect(wrapper.emitted('open-chat')).toEqual([[id]]);
        expect(cloud.agent(id)?.status).toBe('active');
    });

    it('uses the Grok public client and follows only the newly approved Grok inbox', async () => {
        const { cloud, server } = await start({ agents: [] });
        server.providers = [{ provider: 'grok', trial: true, setup: { endpoint: 'https://trial.example.org/api/mcp', clientId: 'or3-grok' } }];
        await cloud.load();
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'grok' as const, 'onUpdate:agentId': (agentId?: string) => wrapper.setProps({ agentId }) }, global });
        expect(wrapper.text()).toContain('or3-grok');
        expect(wrapper.text()).toContain('Remote HTTPS');
        server.agents.push(cloudAgentRow({ provider: 'muse', id: 'muse', status: 'testing', delivery: { kind: 'manual' } }));
        await tick(11000);
        expect(step(wrapper)).toBe('start');
        server.agents.push(cloudAgentRow({ provider: 'grok', id: 'new', status: 'testing', delivery: { kind: 'manual' } }));
        await tick(11000);
        expect(step(wrapper)).toBe('test');
        expect(wrapper.text()).toContain('inbox_reply');
        expect(server.invites).toBe(0);
    });

    it('copies the Muse setup, then follows only a new Muse inbox without event or webhook setup', async () => {
        const { cloud, server } = await start({ agents: [] });
        server.providers = [{ provider: 'muse', trial: true, setup: { endpoint: 'https://trial.example.org/api/mcp', clientId: 'or3-muse' } }];
        await cloud.load();
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'muse' as const, 'onUpdate:agentId': (agentId?: string) => wrapper.setProps({ agentId }) }, global });
        expect(wrapper.find('[aria-label="Copy Setup message"]').exists()).toBe(true);
        const setup = wrapper.get('.cloud-copy').text();
        expect(setup).toContain('https://trial.example.org/api/mcp');
        expect(setup).toContain('or3-muse');
        server.agents.push(cloudAgentRow({ provider: 'chatgpt', id: 'dot', status: 'testing', delivery: { kind: 'events', ready: false } }));
        await tick(11000);
        expect(step(wrapper)).toBe('start');
        server.agents.push(cloudAgentRow({ provider: 'muse', id: 'muse', status: 'testing', delivery: { kind: 'manual' } }));
        await tick(11000);
        expect(step(wrapper)).toBe('test');
        expect(wrapper.text()).toContain('inbox_reply');
        expect(server.invites).toBe(0);
    });

    it('lets cancelled or missing Muse setup restart instead of showing Grok code recovery', async () => {
        const { cloud, server } = await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse', id: 'muse-1', status: 'testing', delivery: { kind: 'manual' } })] });
        server.providers = [{ provider: 'muse', trial: true, setup: { endpoint: 'https://trial.example.org/api/mcp', clientId: 'or3-muse' } }];
        await cloud.load();
        const wrapper = mount(CloudAgentSetup, {
            props: { provider: 'muse' as const, agentId: 'muse-1', 'onUpdate:agentId': (agentId?: string) => wrapper.setProps({ agentId }) },
            global,
        });
        expect(step(wrapper)).toBe('test');
        server.agents.length = 0;
        await cloud.load();
        await flushPromises();
        expect(step(wrapper)).toBe('gone');
        expect(wrapper.text()).not.toContain('eight-character code');
        expect(wrapper.get('[data-primary]').text()).toBe('Start again');
        await wrapper.get('[data-primary]').trigger('click');
        await flushPromises();
        expect(step(wrapper)).toBe('start');
    });

    it('shows three Dot steps without starting a timer, then follows the approved chat', async () => {
        const { cloud, server } = await start({ agents: [] });
        server.providers = [{ provider: 'chatgpt', trial: true, setup: { endpoint: 'https://trial.example.org/api/mcp', clientId: 'trial-client' } }];
        await cloud.load();
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'chatgpt' as const, 'onUpdate:agentId': (agentId?: string) => wrapper.setProps({ agentId }) }, global });
        expect(wrapper.findAll('ol > li')).toHaveLength(3);
        expect(wrapper.get('[aria-label="Copy Server URL"]').text()).toContain('https://trial.example.org/api/mcp');
        expect(wrapper.get('details').attributes('open')).toBeUndefined();
        expect(wrapper.get('details').text()).toContain('trial-client');
        expect(wrapper.text()).not.toContain('Code from OR3');
        await tick(601000);
        expect(server.invites).toBe(0);
        expect(step(wrapper)).toBe('start');
        server.agents.push(cloudAgentRow({ provider: 'chatgpt', id: 'dot-1', status: 'testing', delivery: { kind: 'events', ready: false } }));
        await tick(11000);
        expect(step(wrapper)).toBe('subscribe');
    });

    it('stops offering confirmation when the invitation expires in the comparison step', async () => {
        const agent = cloudAgentRow({ provider: 'grok', status: 'confirm', challenge: '012345', inviteExpiresAt: Date.now() + 1000 });
        await start({ agents: [agent] });
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'grok', agentId: agent.id }, global });
        expect(wrapper.text()).toContain('012 345');
        await tick(1000);
        expect(wrapper.text()).not.toContain('012 345');
        expect(wrapper.get('[data-primary]').text()).toBe('Get a new code');
    });

    it('waits for a Dot event subscription, then the test reply, without asking for webhook keys', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider: 'chatgpt', name: 'Juniper',
            id: 'dot-1', status: 'testing', delivery: { kind: 'events', ready: false } })] });
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'chatgpt', agentId: 'dot-1' }, global });
        expect(step(wrapper)).toBe('subscribe');
        expect(wrapper.text()).toContain('inbox.message');
        expect(wrapper.text()).toContain('inbox_reply');
        expect(wrapper.find('input').exists()).toBe(false);
        server.setAgent('dot-1', { delivery: { kind: 'events', ready: true } });
        await cloud.load();
        expect(step(wrapper)).toBe('test');
        await tick(61000);
        expect(wrapper.text()).toContain('inbox_read');
        expect(wrapper.text()).not.toContain('URL or key');
        server.setAgent('dot-1', { status: 'active' });
        await cloud.load();
        expect(step(wrapper)).toBe('done');
        expect(wrapper.emitted('open-chat')).toBeUndefined();
        await wrapper.get('[data-primary]').trigger('click');
        expect(wrapper.emitted('open-chat')).toEqual([['dot-1']]);
    });

    it('offers a new code when there is none in this browser, and cancelling leaves nothing behind', async () => {
        const { server } = await start({ agents: [cloudAgentRow({ status: 'pending', inviteExpiresAt: 1_800_000_100_000 })] });
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'grok', agentId: 'grok-1' }, global });
        expect(step(wrapper)).toBe('expired');
        expect(wrapper.get('[data-primary]').text()).toBe('Get a new code');
        await wrapper.get('[data-cancel]').trigger('click');
        await flushPromises();
        expect(server.agents).toEqual([]);
        expect(wrapper.emitted('done')).toHaveLength(1);
    });

    it('says when the routine could not be called, and keeps what was typed when saving fails', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ status: 'testing' })] });
        server.add('Test', { alert: 'failed' });
        const wrapper = mount(CloudAgentSetup, { props: { provider: 'grok', agentId: 'grok-1' }, global });
        await flushPromises();
        expect(wrapper.text()).toContain('didn’t answer the call');
        await wrapper.get('[data-primary]').trigger('click');
        const [url, key] = wrapper.findAll('input');
        await url!.setValue('https://routine.example.test/x');
        await key!.setValue('k');
        server.before = method => { if (method === 'PUT') throw new Error('offline'); };
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('Can’t reach OR3');
        expect((wrapper.findAll('input')[0]!.element as HTMLInputElement).value).toBe('https://routine.example.test/x');
        expect(cloud.state.error).toBe('');
    });

    it('only offers providers with instructions, carries on where it was, and says why it can’t', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ status: 'confirm', challenge: '482137' })] });
        server.providers = [{ provider: 'grok', trial: true }, { provider: 'muse', trial: true }];
        await cloud.load();
        const wrapper = mount(CloudAgentAdd, { props: { active: false, 'onUpdate:active': (active: boolean) => wrapper.setProps({ active }) }, global });
        await flushPromises();
        expect(wrapper.findAll('[data-provider]').map(r => r.attributes('data-provider'))).toEqual(['grok']);
        expect(wrapper.text()).toContain('Continue');
        await wrapper.get('[data-provider]').trigger('click');
        await flushPromises();
        expect(step(wrapper)).toBe('compare');

        Object.assign(server, { providers: [], agents: [], unavailable: 'no_https' });
        const off = mount(CloudAgentAdd, { props: { active: false }, global });
        await flushPromises();
        expect(off.text()).toContain('secure public address');
        server.unavailable = 'off';
        await cloud.load();
        await flushPromises();
        expect(off.text()).toBe('');
    });
});

describe('a cloud chat', () => {
    it('keeps an answer in the other split unread until that pane gains focus', async () => {
        const { server, cloud } = await start();
        const turn = server.add('Question', { state: 'fetched' });
        const wrapper = await pane();
        await wrapper.setProps({ focused: false });
        server.answer(turn.requestId, 'Split reply');
        await cloud.refresh('grok-1');
        document.dispatchEvent(new Event('visibilitychange'));
        await flushPromises();
        expect(wrapper.text()).toContain('Split reply');
        expect(cloud.unread('grok-1')).toBe(true);
        await wrapper.setProps({ focused: true });
        expect(cloud.unread('grok-1')).toBe(false);
    });

    it('places the recorded arrival time on the reply separately from the read receipt', async () => {
        const { server } = await start();
        const readAt = Date.now() - 60_000;
        const at = readAt + 14_000;
        server.add('How many?', { state: 'replied', readAt, reply: { text: '240', at, late: false } });
        const wrapper = await pane();
        const times = wrapper.findAll('time');
        expect(times.map(t => t.attributes('datetime'))).toEqual([readAt, at].map(t => new Date(t).toISOString()));
        expect(times[0]!.text()).toMatch(/^Read /);
        expect(times[1]!.attributes('title')).toMatch(/^Received /);
        expect(times[1]!.text()).toBe(new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(at));
    });

    it('marks a late reply as seen while a newer message is still waiting in the open chat', async () => {
        const { server, cloud } = await start();
        const first = server.add('Question', { state: 'stopped' });
        server.add('Next');
        const wrapper = await pane();
        server.answer(first.requestId, 'Late reply', true);
        await cloud.refresh('grok-1');
        await flushPromises();
        expect(wrapper.text()).toContain('Late reply');
        expect(cloud.unread('grok-1')).toBe(false);
    });

    it.each(['muse', 'grok'] as const)('offers a one-time %s check only while a manual message is unread', async provider => {
        const name = provider === 'muse' ? 'Muse' : 'Grok Bot';
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider, name, delivery: { kind: 'manual' } })] });
        server.add('Hello');
        const wrapper = await pane();
        expect(wrapper.find('.cloud-notice').exists()).toBe(false);
        expect(wrapper.get('.cloud-line button').text()).toBe('Check in ' + name);
        expect(wrapper.text()).not.toContain('inbox_read');
        await wrapper.get('.cloud-line button').trigger('click');
        expect(wrapper.get('.cloud-copy').text()).toContain('inbox_read');
        server.update('r1', { state: 'fetched', readAt: Date.now() });
        await cloud.refresh('grok-1');
        await flushPromises();
        expect(wrapper.find('.cloud-copy').exists()).toBe(false);
        expect(wrapper.get('.cloud-line button').text()).toBe('Stop waiting');
    });

    it('opens incomplete Muse setup from the waiting line and hides it once the hook starts', async () => {
        const hook = { kind: 'hook' as const, ready: false, url: 'https://example.org/api/mcp' };
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse', delivery: hook })] });
        server.add('Hello');
        const wrapper = await pane();
        expect(wrapper.get('.cloud-line button').text()).toBe('Finish setup');
        await wrapper.get('.cloud-line button').trigger('click');
        expect(wrapper.get('[role=dialog]').text()).toContain('Muse');
        server.setAgent('grok-1', { delivery: { ...hook, ready: true }, lastContactAt: Date.now() });
        await cloud.load();
        await flushPromises();
        expect(wrapper.get('.cloud-line button').text()).toBe('Stop waiting');
    });

    it('keeps Muse cancellation inline without the manual prompt banner', async () => {
        const { server } = await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse', id: 'grok-1',
            delivery: { kind: 'hook', ready: true, url: 'https://example.org/api/mcp?muse-signal=' + 'a'.repeat(32) } })] });
        const wrapper = await pane();
        await wrapper.get('textarea').setValue('Hello');
        await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(wrapper.text()).not.toContain('Show prompt');
        expect(wrapper.find('.cloud-notice').exists()).toBe(false);
        await tick(66_000);
        expect(wrapper.find('.cloud-notice').exists()).toBe(false);
        const readAt = Date.now();
        server.update('r1', { state: 'fetched', readAt });
        await tick(2100);
        expect(wrapper.get('.cloud-line').text()).toContain('Muse is replying');
        expect(wrapper.get('time').attributes('datetime')).toBe(new Date(readAt).toISOString());
        await wrapper.get('.cloud-line button').trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('You stopped waiting');
    });

    it('reports delayed pickup despite a healthy hook and retries only the original stalled request', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse',
            delivery: { kind: 'hook', ready: true, url: 'https://example.org/api/mcp' } })] });
        const { requestId } = server.add('Hello');
        const wrapper = await pane();
        const refresh = async () => { await cloud.refresh('grok-1'); await flushPromises(); };
        server.museRecovery = { requestId, stalled: false };
        await refresh();
        expect(wrapper.text()).toContain('hasn’t picked up');
        expect(wrapper.find('[data-act=retry]').exists()).toBe(false);
        server.museRecovery = { requestId: 'old', stalled: true };
        await refresh();
        expect(wrapper.find('[data-act=retry]').exists()).toBe(false);
        server.museRecovery = { requestId, stalled: true };
        await refresh();
        await wrapper.get('[data-act=retry]').trigger('click');
        await flushPromises();
        expect(server.calls.filter(c => c.startsWith('POST'))).toEqual(['POST /grok-1/turns/r1/retry']);
        expect(cloud.waitingTurn('grok-1')?.requestId).toBe(requestId);
        expect(wrapper.find('[data-act=retry]').exists()).toBe(false);
        server.update(requestId, { state: 'fetched', readAt: Date.now() });
        server.museRecovery = { requestId, stalled: true };
        await refresh();
        expect(wrapper.text()).toContain('hasn’t answered');
        server.answer(requestId, 'Done');
        await refresh();
        expect(wrapper.find('[data-act=retry]').exists()).toBe(false);
    });

    it('allows file-only sends, removes previews and restores rejected files without storing them in localStorage', async () => {
        const { cloud, server, drafts } = await start();
        const wrapper = await pane();
        const file = { name: 'note.txt', mimeType: 'text/plain' as const, data: 'only in memory' };
        const current = cloud.chat('grok-1');
        current.files = [file];
        await flushPromises();
        expect(wrapper.get('[aria-label="Send message"]').attributes('disabled')).toBeUndefined();
        await wrapper.get('.cloud-compact-files [aria-label="Remove note.txt"]').trigger('click');
        expect(current.files).toEqual([]);
        current.files = [file];
        await flushPromises();
        await wrapper.get('.chat-input-attachments [aria-label="Remove note.txt"]').trigger('click');
        expect(current.files).toEqual([]);
        expect(wrapper.get('[aria-label="Send message"]').attributes('disabled')).toBeDefined();
        current.files = [file];
        server.before = method => { if (method === 'POST') throw refuse(409, 'waiting'); };
        expect(await cloud.send('grok-1')).toBe(false);
        expect(current.files).toEqual([file]);
        expect([...drafts.values.values()].join('')).not.toContain(file.data);
        server.before = undefined;
        expect(await cloud.send('grok-1')).toBe(true);
        expect(current.files).toEqual([]);
    });

    it('shows the message at once, waits calmly, and only then offers to check or stop', async () => {
        const { server } = await start();
        const wrapper = await pane();
        await wrapper.get('textarea').setValue('Hello');
        await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(wrapper.findAll('.chat-message-row').map(r => r.text())).toEqual([
            expect.stringMatching(/^HelloSent /), 'Waiting for GrokStop waiting',
        ]);
        expect(wrapper.find('.cloud-notice').exists()).toBe(false);
        expect(wrapper.find('header').exists()).toBe(false);
        expect(wrapper.get('[role=status].sr-only').text()).toBe('Waiting for Grok');
        expect(wrapper.find('[aria-label="About Grok"]').exists()).toBe(true);
        await tick(66_000);
        expect(wrapper.get('.cloud-notice').text()).toContain('It may still be working');
        expect(wrapper.findAll('.cloud-notice button').map(b => b.text())).toEqual(['Check again', 'Stop waiting']);
        expect(wrapper.get('.cloud-composer').find('.cloud-notice').exists()).toBe(false);

        await wrapper.get('[data-act=stop]').trigger('click');
        await flushPromises();
        expect(wrapper.findAll('.chat-message-row').at(-1)!.text()).toContain('You stopped waiting');
        server.answer('r1', 'Sorry I’m late', true);
        window.dispatchEvent(new Event('focus'));
        await flushPromises();
        expect(wrapper.text()).toContain('Sorry I’m late');
        expect(wrapper.text()).toContain('after you stopped waiting');
    });

    it('starts empty after the connection test, and keeps a message written offline', async () => {
        const { server } = await start();
        server.add('482137');
        server.answer('r1', '482137');
        const wrapper = await pane();
        expect(wrapper.text()).toContain('Message Grok');
        expect(wrapper.text()).not.toContain('482137');
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        await wrapper.get('textarea').setValue('Hello');
        await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(wrapper.get('.cloud-notice').text()).toContain('You’re offline');
        expect(wrapper.get('textarea').element.value).toBe('Hello');
        expect(server.turns['grok-1']).toHaveLength(1);
        online.mockRestore();
    });

    it('explains why a second message can’t go yet, and keeps it', async () => {
        const { server } = await start();
        server.add('One');
        const wrapper = await pane();
        await wrapper.get('textarea').setValue('Two');
        await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(wrapper.get('.cloud-notice').text()).toContain('Still waiting for Grok');
        // Looking for the answer again doesn't take it away.
        await tick(6000);
        expect(wrapper.get('.cloud-notice').text()).toContain('Still waiting for Grok');
        expect(wrapper.get('textarea').element.value).toBe('Two');
        expect(server.turns['grok-1']).toHaveLength(1);
        server.answer('r1', 'Done');
        await tick(3000);
        expect(wrapper.find('.cloud-notice').exists()).toBe(false);
        expect(wrapper.get('[aria-label="Send message"]').attributes('disabled')).toBeUndefined();
    });

    it('explains it too when the first one is still on its way', async () => {
        const { server } = await start();
        const wrapper = await pane();
        const write = async (text: string) => {
            await wrapper.get('textarea').setValue(text);
            await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
        };
        server.before = method => method === 'POST' ? new Promise(done => { setTimeout(done, 500); }) : undefined;
        await write('One');
        await write('Two');
        await tick(600);
        expect(wrapper.get('.cloud-notice').text()).toContain('Still waiting for Grok');
        expect(wrapper.get('textarea').element.value).toBe('Two');
        expect(server.turns['grok-1']).toHaveLength(1);
    });

    it('keeps Enter for a new line in the middle of a composed word', async () => {
        const { server } = await start();
        const wrapper = await pane();
        await wrapper.get('textarea').setValue('にほ');
        await wrapper.get('textarea').trigger('keydown', { key: 'Enter', isComposing: true });
        await flushPromises();
        expect(server.calls.some(c => c.startsWith('POST'))).toBe(false);
    });

    it('is gone from the screen after a switch, and says so for a chat of another workspace', async () => {
        const { server, cloud } = await start();
        server.answer(server.add('Secret question').requestId, 'Secret answer');
        const wrapper = await pane();
        expect(wrapper.text()).toContain('Secret answer');
        server.scope = 'other|workspace';
        server.agents = [];
        cloud.reset();
        await cloud.load();
        await flushPromises();
        expect(wrapper.text()).not.toContain('Secret');
        expect(wrapper.text()).toContain('isn’t in this workspace');
    });

    it('stays readable when it is disconnected or can’t be reached', async () => {
        const { server, cloud } = await start();
        server.answer(server.add('Q').requestId, 'Kept');
        const wrapper = await pane();
        server.before = () => { throw new Error('offline'); };
        await cloud.refresh('grok-1');
        await flushPromises();
        expect(wrapper.text()).toContain('Kept');
        expect(wrapper.get('.cloud-notice').text()).toContain('Can’t reach OR3');
        server.before = undefined;
        await cloud.disconnect('grok-1');
        await flushPromises();
        expect(wrapper.text()).toContain('Kept');
        expect(wrapper.get('.cloud-notice').text()).toContain('is disconnected');
        expect(wrapper.find('textarea').exists()).toBe(false);
    });
});

describe('the sidebar and details', () => {
    it('shows offline only for established automatic delivery and recovers without a message', async () => {
        const hook = { kind: 'hook' as const, ready: false, url: 'https://example.org/api/mcp' };
        const { server, cloud } = await start({ agents: [
            cloudAgentRow({ provider: 'muse', name: 'Muse', delivery: hook }),
            cloudAgentRow({ provider: 'chatgpt', name: 'Dot', id: 'dot', delivery: { kind: 'events', ready: true } }),
            cloudAgentRow({ provider: 'muse', name: 'Manual', id: 'manual', delivery: { kind: 'manual' } }),
        ] });
        const stop = cloud.followPresence();
        try {
            const sidebar = mount(CloudAgentRows, { global });
            const chat = await pane();
            expect(sidebar.text()).not.toContain('Offline');
            server.setAgent('grok-1', { lastContactAt: Date.now() - 3_600_000 });
            server.setAgent('dot', { delivery: { kind: 'events', ready: false } });
            await tick(60_000);
            expect(sidebar.text()).toContain('MuseOffline');
            expect(sidebar.text()).toContain('DotOffline');
            expect(sidebar.text()).toContain('ManualConnected');
            expect(chat.get('.cloud-composer').text()).not.toContain('Offline');
            await chat.get('[aria-label="Chat warnings"]').trigger('click');
            expect(chat.get('.cloud-composer').text()).toContain('Offline');
            server.setAgent('grok-1', { lastContactAt: Date.now(), delivery: { ...hook, ready: true } });
            server.setAgent('dot', { delivery: { kind: 'events', ready: true } });
            window.dispatchEvent(new Event('focus'));
            await flushPromises();
            expect(sidebar.text()).not.toContain('Offline');
            expect(chat.get('.cloud-composer').text()).not.toContain('Offline');
        } finally { stop(); }
    });

    it('lists each agent with its last words, and opens unfinished ones where they were', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow(), cloudAgentRow({ id: 'two', name: 'Travel Bot', status: 'testing', delivery: { kind: 'routine', ready: false }, createdAt: 2 })] });
        server.answer(server.add('Q').requestId, 'The last words');
        const wrapper = mount(CloudAgentRows, { global });
        await flushPromises();
        expect(wrapper.findAll('[data-cloud-agent]').map(r => r.text())).toEqual(['GrokThe last words', 'Travel BotFinish setting up']);
        cloud.setDraft('grok-1', 'Half');
        await flushPromises();
        expect(wrapper.text()).toContain('Draft: Half');
        await wrapper.findAll('.cloud-row__open')[1]!.trigger('click');
        await flushPromises();
        expect(wrapper.get('.cloud-setup').attributes('data-step')).toBe('routine');
        await wrapper.setProps({ query: 'travel' });
        expect(wrapper.findAll('[data-cloud-agent]')).toHaveLength(1);
    });

    it('folds disconnected conversations until expanded or searched', async () => {
        await start({ agents: [cloudAgentRow(), cloudAgentRow({ id: 'two', name: 'Old bot', status: 'revoked' })] });
        const wrapper = mount(CloudAgentRows, { global });
        const rows = () => wrapper.findAll('[data-cloud-agent]').map(row => row.attributes('data-cloud-agent'));
        expect(rows()).toEqual(['grok-1']);
        const toggle = wrapper.get('button[aria-controls]');
        await toggle.trigger('click');
        expect(rows()).toEqual(['grok-1', 'two']);
        await toggle.trigger('click');
        await wrapper.setProps({ query: 'OLD' });
        expect(rows()).toEqual(['two']);
        await wrapper.setProps({ query: '' });
        expect(rows()).toEqual(['grok-1']);
    });

    it.each([
        ['muse', 'Open Muse', 'https://muse.ai/'],
        ['chatgpt', 'Open ChatGPT', 'https://chatgpt.com/'],
    ] as const)('links to %s from active connections only', async (provider, label, url) => {
        const { cloud, server } = await start({ agents: [cloudAgentRow({ provider, id: 'my-app', status: 'active' })] });
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'my-app' }, global });
        const link = wrapper.get('a[data-open-service]');
        expect(link.text()).toBe(label);
        expect(link.attributes()).toMatchObject({ href: url, target: '_blank', rel: 'noopener noreferrer' });
        server.setAgent('my-app', { status: 'revoked' });
        await cloud.load();
        await flushPromises();
        expect(wrapper.find('[data-open-service]').exists()).toBe(false);
    });

    it('cancels a pending disconnect when another device disconnects instead of offering deletion in its place', async () => {
        const { server, cloud } = await start();
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'grok-1' }, global });
        await wrapper.get('[data-ask-end]').trigger('click');
        const disconnect = wrapper.get('[data-end]');
        server.setAgent('grok-1', { status: 'revoked' });
        await cloud.load();
        await flushPromises();
        expect(wrapper.find('[data-end]').exists()).toBe(false);
        await disconnect.trigger('click');
        expect(server.calls.some(c => c.includes('/history'))).toBe(false);
        await wrapper.get('[data-ask-end]').trigger('click');
        expect(wrapper.get('[data-end]').text()).toBe('Delete chat');
        await wrapper.get('[data-end]').trigger('click');
        await flushPromises();
        expect(server.agents).toHaveLength(0);
    });

    it('offers Grok polling as an opt-in prompt only while connected', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider: 'grok', delivery: { kind: 'manual' } })] });
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'grok-1' }, global });
        expect(wrapper.text()).toContain('Check in Grok Bot');
        expect(wrapper.get('details summary').text()).toBe('Set up automatic replies');
        expect(wrapper.get('details').attributes('open')).toBeUndefined();
        expect(wrapper.get('details .cloud-copy').text()).toContain('polls inbox_read');
        expect(wrapper.get('details').text()).toContain('requestId');
        server.setAgent('grok-1', { status: 'revoked' });
        await cloud.load();
        await flushPromises();
        expect(wrapper.find('.cloud-copy').exists()).toBe(false);
    });

    it('shows Dot resume instructions only when monitoring has stopped', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({ provider: 'chatgpt', delivery: { kind: 'events', ready: true } })] });
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'grok-1' }, global });
        expect(wrapper.find('.cloud-copy').exists()).toBe(false);
        server.setAgent('grok-1', { delivery: { kind: 'events', ready: false } });
        await cloud.load();
        await flushPromises();
        expect(wrapper.text()).toContain('resume automatic replies');
    });

    it('reports a working backup when Muse has stopped primary checks', async () => {
        await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse', lastContactAt: Date.now() - 3_600_000,
            lastBackupAt: Date.now(), delivery: { kind: 'hook', ready: false, url: 'https://example.org/api/mcp' } })] });
        const sidebar = mount(CloudAgentRows, { global });
        const chat = await pane();
        expect(sidebar.text()).toContain('Backup only');
        expect(chat.get('.cloud-composer').text()).not.toContain('Backup only');
        await chat.get('[aria-label="Chat warnings"]').trigger('click');
        expect(chat.get('.cloud-composer').text()).toContain('Backup only');
        await chat.get('textarea').setValue('Hi Muse');
        await chat.get('textarea').trigger('keydown', { key: 'Enter' });
        await flushPromises();
        expect(chat.text()).toContain('Queued for the next backup check');
        expect(sidebar.text()).toContain('Queued for the next backup check');
        expect(chat.get('.cloud-composer').text()).not.toContain('Offline');
    });

    it('surfaces awaiting Muse setup with an open keyboard-scrollable copy field', async () => {
        await start({ agents: [cloudAgentRow({ provider: 'muse', name: 'Muse',
            delivery: { kind: 'hook', ready: false, url: 'https://example.org/api/mcp' } })] });
        const wrapper = mount(CloudAgentDialog, { props: { agentId: 'grok-1' }, global });
        expect(wrapper.text()).toContain('Setup required');
        const setupDetails = wrapper.findAll('details')[0]!;
        expect(setupDetails.attributes('open')).toBeDefined();
        const copyButton = setupDetails.get('button[aria-label="Copy Muse setup message"]');
        const proseRegion = setupDetails.get('[role="region"][tabindex="0"]');
        expect(copyButton.element.contains(proseRegion.element)).toBe(false);
    });

    it('keeps standing access opt-in and identifies the chat that needs approval', async () => {
        const { cloud, server } = await start({ agents: [cloudAgentRow({ tools: true })] });
        const requestId = crypto.randomUUID();
        server.add('Use a tool', {
            requestId, state: 'fetched', tools: [{
                requestId, callId: 'one', arguments: { text: 'Hello' }, name: 'notes_append',
                mode: 'ask', state: 'pending', started: Date.now(), runtime: 'client', version: crypto.randomUUID(),
            }],
        });
        const change = vi.spyOn(cloud, 'changeTool');
        const wrapper = await pane();
        const sidebar = mount(CloudAgentRows, { global });
        expect(sidebar.text()).toContain('Needs approval');
        expect(wrapper.text()).toContain('needs your approval');
        expect(wrapper.find('.cloud-line[data-waiting]').exists()).toBe(false);
        const allow = wrapper.findAll('button').find(button => button.text() === 'Allow once')!;
        expect(allow.attributes('disabled')).toBeDefined();
        await tick(520);
        expect(allow.attributes('disabled')).toBeUndefined();
        expect(wrapper.text()).not.toContain('Always allow');
        expect(wrapper.find('[role=checkbox], input[type=checkbox]').exists()).toBe(false);
        await wrapper.get('[aria-label="More approval options"]').trigger('click');
        expect(wrapper.text()).toContain('Always allow this tool');
        expect(allow.text()).toBe('Allow once');
        await allow.trigger('click');
        expect(change).not.toHaveBeenCalled();
    });

    it('offers tools only on a supporting active connection', async () => {
        await start({ agents: [cloudAgentRow({ tools: true })] });
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'grok-1' }, global });
        const tools = wrapper.get('.cloud-details__tools');
        expect(tools.text()).toBe('Tool access');
        await tools.trigger('click');
        expect(wrapper.emitted('tools')).toHaveLength(1);
        await wrapper.get('[data-ask-end]').trigger('click');
        expect(wrapper.find('.cloud-details__tools').exists()).toBe(false);
    });

    it('shows the last check-in only while delivery is offline', async () => {
        const { server, cloud } = await start({ agents: [cloudAgentRow({
            provider: 'chatgpt', delivery: { kind: 'events', ready: true }, lastContactAt: Date.now(),
        })] });
        const wrapper = mount(CloudAgentDetails, { props: { agentId: 'grok-1' }, global });
        expect(wrapper.text()).not.toContain('Last check-in');
        server.setAgent('grok-1', { delivery: { kind: 'events', ready: false } });
        await cloud.load();
        expect(wrapper.text()).toContain('Last check-in');
    });

    it('searches beyond the visible tools and restores only the filters from a link', async () => {
        const { cloud } = await start({ agents: [cloudAgentRow({ tools: true })] });
        const server = Array.from({ length: 15 }, (_, index) => ({
            name: 'notes_' + (index + 10), description: 'Notes', plugin: 'Notes',
            runtime: 'server' as const, parameters: { type: 'object' as const },
        }));
        vi.spyOn(cloud, 'tools').mockResolvedValue({ grants: [], server });
        const change = vi.spyOn(cloud, 'changeTool');
        const open = async () => {
            const wrapper = mount(CloudAgentDialog, {
                props: { agentId: 'grok-1', initialTools: true },
                global: { stubs: { ...global.stubs, UCheckbox: true, USelect: { template: '<button />' } } },
            });
            await flushPromises();
            return wrapper;
        };
        const original = location.href;
        try {
            const first = await open();
            expect(first.findAll('[data-tool]')).toHaveLength(12);
            await first.findAll('button').find(b => b.text() === 'Show more tools')!.trigger('click');
            expect(first.findAll('[data-tool]').length).toBeGreaterThanOrEqual(15);
            await first.get('input').setValue('notes_24');
            const hash = location.hash;
            expect(toolFilters(hash)).toEqual({ id: 'grok-1', query: 'notes_24', enabledOnly: false });
            first.unmount();
            expect(location.hash).toBe('');
            history.replaceState(history.state, '', hash);
            const restored = await open();
            expect(restored.findAll('[data-tool]')).toHaveLength(1);
            expect(restored.get('[data-tool]').attributes('data-tool')).toBe('notes_24');
            await restored.get('[aria-label="Back to Grok"]').trigger('click');
            expect(location.hash).toBe('');
            expect(change).not.toHaveBeenCalled();
        } finally {
            history.replaceState(history.state, '', original);
        }
    });

    it('keeps the same bottom sheet size when navigating agent settings on mobile', async () => {
        isMobile.value = true;
        await start({ agents: [cloudAgentRow({ tools: true })] });
        const USlideover = {
            props: ['side', 'open', 'title', 'ui'], emits: ['after:leave'],
            template: '<div :data-side="side" :aria-label="title"><slot name="content" /></div>',
        };
        const wrapper = mount(CloudAgentDialog, {
            props: { agentId: 'grok-1' }, attachTo: document.body,
            global: { components: { USlideover }, stubs: { ...global.stubs, UPopover: true, CloudTools: true } },
        });
        const sheet = wrapper.getComponent(USlideover);
        const overviewUI = sheet.props('ui');
        expect(sheet.props()).toMatchObject({ side: 'bottom', open: true, title: 'Grok' });
        expect(wrapper.find('[role=dialog]').exists()).toBe(false);
        await sheet.get('.cloud-details__tools').trigger('click');
        expect(sheet.props('title')).toBe('Tool access');
        expect(sheet.props('ui')).toEqual(overviewUI);
        const back = sheet.get('[aria-label="Back to Grok"]');
        expect(document.activeElement).toBe(back.element);
        await back.trigger('click');
        expect(sheet.props('ui')).toEqual(overviewUI);
        expect(document.activeElement).toBe(sheet.get('.cloud-details__tools').element);
        await sheet.get('[aria-label="Close agent settings"]').trigger('click');
        expect(sheet.props('open')).toBe(false);
        expect(wrapper.emitted('close')).toBeUndefined();
        sheet.vm.$emit('after:leave');
        expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('asks once before disconnecting, in the same dialog', async () => {
        const { server } = await start();
        const wrapper = mount(CloudAgentDialog, { props: { agentId: 'grok-1' }, global });
        expect(wrapper.text()).toContain('read and reply to this chat');
        expect(wrapper.find('.cloud-details__tools').exists()).toBe(false);
        await wrapper.get('[data-ask-end]').trigger('click');
        expect(wrapper.get('[role=alert]').text()).toContain('Your chat stays');
        expect(server.agents[0]!.status).toBe('active');
        await wrapper.get('[data-end]').trigger('click');
        await flushPromises();
        expect(server.agents[0]!.status).toBe('revoked');
        expect(wrapper.text()).toContain('Disconnected');
    });
});
