/** The Mac app's screens against the pretend computer, over the pretend bridge. */
import { agentPopoverStub } from '~/components/agents/__tests__/agent-popover-stub';
import { renderSVG } from 'uqr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { Component } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { DeviceSession } from '../../../../packages/agent-link/src/session';
import { DESKTOP_BRIDGE_KEY, type LinkOffer } from '../../../../packages/agent-link/src/contract';
import { pretendDesktop, pretendInstaller, PretendConnector, type PretendDesktop } from '../../../../packages/agent-link/test-kit';
import { createDesktopTransport } from '~/composables/agents/desktopTransport';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import AgentTrustedDevicesPanel from '~/components/agents/AgentTrustedDevicesPanel.vue';
import AgentConnectDialog from '~/components/agents/AgentConnectDialog.vue';
import EnableWorkspaceAgents from '~/components/agents/EnableWorkspaceAgents.vue';
import AgentConnectCard from '~/components/agents/AgentConnectCard.vue';
import DesktopAccountItem from '../DesktopAccountItem.vue';
import DesktopAgentList from '../DesktopAgentList.vue';
import DesktopAgentsPage from '../DesktopAgentsPage.vue';
import DesktopScreen from '../DesktopScreen.vue';
import DesktopSettings from '../DesktopSettings.vue';
import { registerDesktopApp } from '../register';
import { listDashboardPluginPages } from '~/composables/dashboard/useDashboardPlugins';
import { linkAsked, quickChatAsked, SCREEN_PATH, screenFromHash, TERMINAL_RUNNING, threadFromHash, unopenedThread } from '../shell';
import { finishSignIn, needsSignIn } from '../start';

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
vi.mock('~/composables/agents/useAgentAccess', async () => {
    const { ref } = await import('vue');
    return { useAgentAccess: () => ({ visible: ref(true), trustedClient: true, userEnabled: ref(true), setUserEnabled: vi.fn() }) };
});

const openAgentThread = vi.hoisted(() => vi.fn());
vi.mock('~/composables/agents/useAgentNavigation', async original => {
    const actual = await original<typeof import('~/composables/agents/useAgentNavigation')>();
    return { ...actual, useAgentNavigation: () => ({ ...actual.useAgentNavigation(), openAgentThread }) };
});

/** The development page on 127.0.0.1:3000 counts as the host, which a test build can't be. */
const terminal = vi.hoisted(() => ({ host: false }));
vi.mock('~/composables/agents/agentTransport', async original => {
    const actual = await original<typeof import('~/composables/agents/agentTransport')>();
    return { ...actual, isHostClient: () => terminal.host || actual.isHostClient() };
});

enableAutoUnmount(afterEach);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    setAgentSession(null);
    vi.unstubAllGlobals();
    localStorage.clear();
    linkAsked.value = false;
    quickChatAsked.value = false;
    unopenedThread.value = '';
    terminal.host = false;
    Reflect.deleteProperty(window, DESKTOP_BRIDGE_KEY);
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubs = {
    UPopover: agentPopoverStub,
    USelect: {
        props: ['modelValue', 'items'], emits: ['update:modelValue'],
        template: `<select :value="modelValue" @change="$emit('update:modelValue', Number($event.target.value))">
            <option v-for="item in items" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>`,
    },
    USwitch: {
        props: ['modelValue', 'disabled'], emits: ['update:modelValue'],
        template: '<button type="button" role="switch" :aria-checked="String(modelValue)" :disabled="disabled" @click="$emit(\'update:modelValue\', !modelValue)" />',
    },
    UInput: {
        props: ['modelValue'], emits: ['update:modelValue', 'blur'],
        template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @blur="$emit(\'blur\')" />',
    },
};

async function mac(options: ConstructorParameters<typeof PretendConnector>[0] = {}, prepare?: (bridge: PretendDesktop) => void) {
    const host = await new PretendConnector({ pace: 1, dialog: async () => true, ...options }).start();
    cleanups.push(() => host.stop());
    const bridge = pretendDesktop(host);
    prepare?.(bridge);
    Object.assign(window, { [DESKTOP_BRIDGE_KEY]: bridge });
    vi.stubGlobal('location', { protocol: 'tauri:', origin: 'tauri://localhost' });
    const session = createAgentSession({ transport: createDesktopTransport(bridge) });
    cleanups.push(() => session.disconnect());
    setAgentSession(session);
    await session.connect();
    return { host, bridge, session };
}
/** On its own route, as the app shows it. */
function mountIn(component: Component, hash = '') {
    const history = createMemoryHistory();
    history.replace(SCREEN_PATH + hash);
    const router = createRouter({ history, routes: [{ path: '/:any(.*)*', component }] });
    return mount(component, { attachTo: document.body, global: { stubs, plugins: [router] } });
}
/** The pretend computer answers after real timers, so wait for the screen instead of guessing. */
const see = (check: () => unknown) => vi.waitFor(check, { timeout: 4000, interval: 10 });

const openclaw = (ends: 'ready' | 'failed' = 'ready', stepMs = 5) => pretendInstaller('openclaw', 'OpenClaw', { ends, stepMs });
const row = (wrapper: ReturnType<typeof mount>, name: string) => wrapper.findAll('article').find(item => item.get('h3').text() === name)!;

describe('agents on this Mac', () => {
    it('targets the requested bird from a workspace and opens the same picker from the agent menu', async () => {
        const { session } = await mac();
        session.state.birdIds = ['pip'];
        session.state.canHatch = true;
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        const wrapper = mountIn(DesktopAgentsPage, `#or3-mac=agents&bird=${codex.id}&request=first&server`);
        await see(() => expect(wrapper.get('.desktop-bird h2').text()).toBe('Change bird for Codex'));
        expect(wrapper.find('.desktop-bird [data-hatch]').exists()).toBe(true);
        await wrapper.vm.$router.replace({ hash: '#or3-mac=agents&server' });
        await see(() => expect(row(wrapper, 'Hermes')).toBeTruthy());
        await row(wrapper, 'Hermes').get('[data-agent-menu]').trigger('click');
        await row(wrapper, 'Hermes').get('[data-change-bird]').trigger('click');
        expect(wrapper.get('.desktop-bird h2').text()).toBe('Change bird for Hermes');
        await wrapper.get('.desktop-bird [aria-label="Back"]').trigger('click');
        expect(wrapper.find('.desktop-bird').exists()).toBe(false);
    });

    it('shows the product under a renamed agent on the Mac agents page', async () => {
        const { session } = await mac();
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(row(wrapper, 'Codex')?.get('[role=status]').text()).toBe('Connected'));
        const agent = row(wrapper, 'Codex');
        expect(agent.get('[data-open-chat]').attributes('aria-label')).toBe('Open chat with Codex');
        openAgentThread.mockClear();
        await agent.get('[data-agent-menu]').trigger('click');
        await agent.get('[data-agent-facts]').trigger('click');
        expect(agent.find('dl').exists()).toBe(true);
        expect(openAgentThread).not.toHaveBeenCalled();
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        await session.renameAgent(codex.id, 'strawbz');
        await see(() => expect(row(wrapper, 'strawbz')?.get('[role=status]').text()).toBe('Codex · Connected'));
    });

    it('opens the connected app from its menu only when the Mac offers it', async () => {
        const { session } = await mac();
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(row(wrapper, 'Codex')).toBeTruthy());
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        codex.canOpenApp = true;
        const open = vi.spyOn(session, 'openApp').mockResolvedValue({ ok: true });
        expect(row(wrapper, 'Codex').find('[data-open-app]').exists()).toBe(false);
        await row(wrapper, 'Codex').get('[data-agent-menu]').trigger('click');
        const button = row(wrapper, 'Codex').get('[data-open-app]');
        expect(button.text()).toBe('Open Codex');
        await button.trigger('click');
        expect(open).toHaveBeenCalledWith(codex);
    });

    it('renames an agent in its row, keeps the name after a failure, and leaves its chats alone', async () => {
        const { host, session } = await mac();
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(row(wrapper, 'Codex')).toBeTruthy());
        const titles = session.state.threads.map(thread => thread.title);
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        // Nothing beside the name. It is with the row's other actions.
        expect(row(wrapper, 'Codex').find('[data-rename-agent]').exists()).toBe(false);
        await row(wrapper, 'Codex').get('[data-agent-menu]').trigger('click');
        const action = row(wrapper, 'Codex').get('[data-rename-agent]');
        expect([action.text(), action.attributes('aria-label')]).toEqual(['Rename agent', 'Rename agent Codex']);
        await action.trigger('click');
        const input = wrapper.get<HTMLInputElement>('[data-agent-name]');
        await see(() => expect(document.activeElement).toBe(input.element));
        expect(input.element.value).toBe('Codex');

        // Escape closes the field and not the panel around it.
        const outside = vi.fn();
        document.addEventListener('keydown', outside);
        await input.trigger('keydown', { key: 'Escape' });
        document.removeEventListener('keydown', outside);
        expect(outside).not.toHaveBeenCalled();
        await see(() => expect(document.activeElement).toBe(row(wrapper, 'Codex').get('[data-agent-menu]').element));

        await row(wrapper, 'Codex').get('[data-agent-menu]').trigger('click');
        await row(wrapper, 'Codex').get('[data-rename-agent]').trigger('click');
        const rename = session.renameAgent;
        session.renameAgent = async () => ({ ok: false, error: 'Couldn’t rename the agent. Try again.' });
        await wrapper.get('[data-agent-name]').setValue('Reviewer');
        await wrapper.get('[data-rename-form]').trigger('submit');
        await see(() => expect(wrapper.get('article [role=alert]').text()).toBe('Couldn’t rename the agent. Try again.'));
        expect(wrapper.get<HTMLInputElement>('[data-agent-name]').element.value).toBe('Reviewer');
        session.renameAgent = rename;
        await wrapper.get('[data-rename-form]').trigger('submit');
        await see(() => expect(row(wrapper, 'Reviewer')).toBeTruthy());
        expect(wrapper.find('[data-rename-form]').exists()).toBe(false);
        expect(host.agents.bindings.find(binding => binding.id === codex.id)!.displayName).toBe('Reviewer');
        expect(session.state.threads.map(thread => thread.title)).toEqual(titles);
    });

    it('opens the name a workspace asked for, again when asked again, and goes back there afterwards', async () => {
        const { bridge, session } = await mac();
        await bridge.server({ action: 'signIn' });
        const asked = vi.spyOn(bridge, 'server');
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        const hash = (request: string) => `#or3-mac=agents&rename=${codex.id}&request=${request}&server`;
        const wrapper = mountIn(DesktopAgentsPage, hash('first'));
        await see(() => expect(row(wrapper, 'Codex').find('[data-agent-name]').exists()).toBe(true));
        await wrapper.get('[data-cancel-rename]').trigger('click');
        await see(() => expect(asked).toHaveBeenCalledWith({ action: 'open' }));
        expect(wrapper.find('[data-agent-name]').exists()).toBe(false);
        asked.mockClear();
        await wrapper.vm.$router.replace({ hash: hash('second') });
        await see(() => expect(wrapper.find('[data-agent-name]').exists()).toBe(true));
        await wrapper.get('[data-agent-name]').setValue('Reviewer');
        await wrapper.get('[data-rename-form]').trigger('submit');
        await see(() => expect(asked).toHaveBeenCalledWith({ action: 'open' }));
        expect(session.state.bindings.find(binding => binding.id === codex.id)!.displayName).toBe('Reviewer');
    });

    it('waits through a brief reconnect and offers a retry if the connector is unavailable', async () => {
        const { session } = await mac();
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'Codex')).toBeTruthy());
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(wrapper.find('.agent-skeleton').exists()).toBe(true);
        expect(wrapper.find('[data-retry-connector]').exists()).toBe(false);
        session.state.status = 'unavailable';
        await flushPromises();
        expect(wrapper.find('[data-retry-connector]').exists()).toBe(true);
    });

    it('allows removing an existing device without offering a new link while agents are off', async () => {
        const { session, host } = await mac();
        await host.device().link(await host.startLink(), 'Work laptop').outcome;
        session.state.host!.userEnabled = false;
        session.state.detected = [];
        session.state.detection = 'unavailable';
        const rescan = vi.spyOn(session, 'rescan');
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(wrapper.text()).toContain('Work laptop'));
        expect(wrapper.find('[data-link-device]').exists()).toBe(false);
        expect(rescan).not.toHaveBeenCalled();
        await wrapper.get('[data-access]').trigger('click');
        await wrapper.get('[data-remove]').trigger('click');
        await wrapper.get('[data-confirm-remove]').trigger('click');
        await see(() => expect(host.devices()).toHaveLength(0));
        expect(wrapper.find('[data-link-device]').exists()).toBe(false);
    });

    it.each(['Cancel', 'Turn on Agents', 'Dismiss'])('only enables workspace Agents on explicit approval (%s)', async label => {
        const wrapper = mount(EnableWorkspaceAgents, {
            props: { open: true },
            global: { stubs: { AppModal: {
                template: '<div><button @click="$emit(\'update:open\', false)">Dismiss</button><slot /><slot name="footer" /></div>',
            } } },
        });
        await wrapper.findAll('button').find(button => button.text() === label)!.trigger('click');
        expect(wrapper.emitted('close')).toEqual([[label === 'Turn on Agents']]);
    });

    it('filters Add agent without losing the selection or starting an install on disclosure', async () => {
        const { host } = await mac({ installers: [openclaw()] });
        const wrapper = mount(AgentConnectDialog, {
            attachTo: document.body,
            props: { open: true },
            global: { stubs: { ...stubs, AppModal: { template: '<div><slot /></div>' }, DesktopAccountItem: true } },
        });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        expect(wrapper.get('[data-filter=all]').attributes('aria-pressed')).toBe('true');
        await wrapper.get('[data-filter=cloud]').trigger('click');
        expect(wrapper.get('.desktop-agents').isVisible()).toBe(false);
        await wrapper.get('[data-provider=grok]').trigger('click');
        expect(wrapper.get('[data-cloud-intro]').text()).toContain('Grok Bot');
        expect(wrapper.find('.agent-filters').exists()).toBe(false);
        await wrapper.get('[data-back-agents]').trigger('click');
        expect(wrapper.get('[data-filter=cloud]').attributes('aria-pressed')).toBe('true');
        await wrapper.get('[data-filter=mac]').trigger('click');
        expect(wrapper.get('.cloud-add').isVisible()).toBe(false);
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        const claw = row(wrapper, 'OpenClaw');
        expect(claw.find('[data-install]').exists()).toBe(false);
        const disclosure = claw.get<HTMLButtonElement>('[data-details]');
        disclosure.element.focus();
        await disclosure.trigger('click');
        expect(document.activeElement).toBe(disclosure.element);
        const tabOrder = claw.findAll('button:enabled').map(button => button.element);
        expect(tabOrder[tabOrder.indexOf(disclosure.element) + 1]).toBe(claw.get('[data-install]').element);
        expect(host.agents.bindings.map(item => item.agentKey)).not.toContain('openclaw');
        await wrapper.setProps({ open: false });
        await wrapper.setProps({ open: true });
        expect(wrapper.get('[data-filter=all]').attributes('aria-pressed')).toBe('true');
    });

    it('keeps Install explicit and turns the connected row into a chat target', async () => {
        const { host } = await mac({ installers: [openclaw()] });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        expect(wrapper.findAll('article').map(item => item.get('h3').text())).toEqual(['Codex', 'Hermes', 'OpenClaw']);
        expect(row(wrapper, 'Codex').get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with');
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(row(wrapper, 'OpenClaw').find('[role=progressbar]').exists()).toBe(true));
        await see(() => expect(row(wrapper, 'OpenClaw').get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        expect(host.agents.bindings.map(item => item.agentKey)).toContain('openclaw');
        // Nobody is taken away from what they are doing.
        expect(wrapper.emitted('open-thread')).toBeUndefined();
        await row(wrapper, 'OpenClaw').get('[data-open-chat]').trigger('click');
        await see(() => expect(wrapper.emitted('open-thread')).toHaveLength(1));

        await row(wrapper, 'OpenClaw').get('[data-agent-menu]').trigger('click');
        await row(wrapper, 'OpenClaw').get('[data-disconnect]').trigger('click');
        expect(host.agents.bindings.map(item => item.agentKey)).toContain('openclaw');
        await row(wrapper, 'OpenClaw').get('[data-confirm-disconnect]').trigger('click');
        await see(() => expect(host.agents.bindings.map(item => item.agentKey)).not.toContain('openclaw'));
    });

    it('updates the plugin from the OpenClaw menu without disconnecting or opening a chat', async () => {
        // A binding refresh can replace the catalog during the update. Report
        // the available update from the computer until installation completes.
        const installer = openclaw();
        const finish = Promise.withResolvers<void>();
        let updated = false;
        const { session, host } = await mac({ installers: [installer] }, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                const answer = await request(message, signal);
                const body = answer.body as { catalog?: Record<string, unknown>[] };
                const card = body?.catalog?.find(item => item.agentKey === 'openclaw');
                if (card?.connectedBindingId && !updated) card.recoveryAction = { kind: 'update', label: 'Update plugin', instructions: '', requiresConfirmation: true };
                return answer;
            };
        });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        const claw = () => row(wrapper, 'OpenClaw');
        await see(() => expect(claw()).toBeTruthy());
        await claw().get('[data-install]').trigger('click');
        await see(() => expect(claw().get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        const install = installer.install.bind(installer);
        installer.install = async (plan, report, signal) => {
            report({ phase: 'downloading', sentence: 'Downloading OpenClaw.', progress: 0 });
            await finish.promise;
            await install(plan, report, signal);
            updated = true;
        };
        const ids = () => host.agents.bindings.map(binding => binding.id);
        const before = ids();
        await claw().get('[data-agent-menu]').trigger('click');
        expect(claw().get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with');
        await claw().get('[data-update-plugin]').trigger('click');
        try {
            await session.rescan();
            await see(() => expect(claw().get('[role=progressbar]').attributes('aria-valuenow')).toBe('0'));
        } finally { finish.resolve(); }
        await see(() => {
            expect(updated).toBe(true);
            expect(claw().get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with');
            expect(claw().find('[data-update-plugin]').exists()).toBe(false);
        });
        expect(ids()).toEqual(before);
        expect(wrapper.emitted('open-thread')).toBeUndefined();
    });

    it('says one sentence after a failure and tries again', async () => {
        const installer = openclaw('failed');
        await mac({ installers: [installer] });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(row(wrapper, 'OpenClaw').find('[data-retry]').exists()).toBe(true));
        expect(row(wrapper, 'OpenClaw').get('[role=status]').text()).toContain('The download stopped.');
        installer.ends = 'ready';
        await row(wrapper, 'OpenClaw').get('[data-retry]').trigger('click');
        await see(() => expect(row(wrapper, 'OpenClaw').get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
    });

    it('stops an install and goes back to the first button', async () => {
        await mac({ installers: [openclaw('ready', 200)] });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(row(wrapper, 'OpenClaw').find('[data-cancel-install]').exists()).toBe(true));
        await row(wrapper, 'OpenClaw').get('[data-cancel-install]').trigger('click');
        await see(() => expect(row(wrapper, 'OpenClaw').find('[data-install]').exists()).toBe(true));
    });

    it('does not open a chat when a quick install finishes after dismissal', async () => {
        await mac({ installers: [openclaw('ready', 30)] });
        const wrapper = mount(DesktopAgentList, { props: { quick: true }, global: { stubs } });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        window.dispatchEvent(new Event('or3-panel-dismissed'));
        await see(() => expect(row(wrapper, 'OpenClaw').get('[data-open-chat]').attributes('aria-label')).toContain('New chat with'));
        expect(wrapper.emitted('open-thread')).toBeUndefined();
    });

    it('keeps agents off until explicitly enabled and respects disabling again', async () => {
        const { session } = await mac();
        const host = session.state.host!;
        host.userEnabled = false;
        const enable = vi.spyOn(session, 'setUserEnabled').mockImplementation(async on => {
            host.userEnabled = on;
            return { ok: true };
        });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await flushPromises();
        expect(enable).not.toHaveBeenCalled();
        await wrapper.get('[data-enable-agents]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes')).toBeTruthy());
        session.state.host!.userEnabled = false;
        await see(() => expect(wrapper.find('[data-enable-agents]').exists()).toBe(true));
        expect(enable).toHaveBeenCalledTimes(1);
    });

    it('restarts a stopped connector from Try again without requesting Terminal takeover', async () => {
        let stopped = true;
        const restart = vi.fn(async () => { stopped = false; });
        const { bridge, session } = await mac({}, bridge => {
            bridge.retryConnector = restart;
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (stopped) throw new Error('offline');
                return request(message, signal);
            };
        });
        session.state.status = 'unavailable';
        const calls = vi.spyOn(bridge, 'request');
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(wrapper.find('[data-retry-connector]').exists()).toBe(true));
        expect(restart).not.toHaveBeenCalled();
        await wrapper.get('[data-retry-connector]').trigger('click');
        await see(() => expect(row(wrapper, 'Codex')).toBeTruthy());
        expect(restart).toHaveBeenCalledOnce();
        expect(calls.mock.calls.some(([message]) => message.path === '/api/desktop/take-over')).toBe(false);
    });

    it('offers to take over from a connector started in Terminal', async () => {
        let terminal = true;
        const asked: string[] = [];
        await mac({}, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                asked.push(`${message.method} ${message.path}`);
                if (message.path === '/api/desktop/take-over') {
                    terminal = false;
                    return { status: 200, body: {} };
                }
                return terminal ? { status: 409, body: { code: TERMINAL_RUNNING } } : request(message, signal);
            };
        });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(wrapper.text()).toContain('OR3 is already running from Terminal.'));
        expect(wrapper.findAll('article')).toHaveLength(0);
        await wrapper.get('[data-take-over]').trigger('click');
        await see(() => expect(wrapper.findAll('article').length).toBeGreaterThan(0));
        expect(asked).toContain('POST /api/desktop/take-over');
    });
});

describe('several agents of one product on this Mac', () => {
    /** The pretend OpenClaw, which has more agents once it is there. */
    async function claw(options: ConstructorParameters<typeof PretendConnector>[0], change: (card: Record<string, unknown>) => Record<string, unknown> = card => card) {
        const connects: unknown[] = [];
        const { host } = await mac({ ...options }, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/bindings' && message.method === 'POST') connects.push(message.body);
                const answer = await request(message, signal);
                const body = answer.body as { catalog?: Record<string, unknown>[] };
                return body?.catalog ? { ...answer, body: { ...body, catalog: body.catalog.map(change).flatMap(card =>
                    card.agentKey === 'openclaw' && card.status === 'ready'
                        ? [card, { ...card, profileId: 'default/research', agentName: 'Research', connectedBindingId: undefined }] : [card]) } } : answer;
            };
        });
        const wrapper = mount(DesktopAgentList, { attachTo: document.body, global: { stubs } });
        return { host, wrapper, connects };
    }
    const claws = (wrapper: VueWrapper) => wrapper.findAll('[data-product=openclaw] h3').map(item => item.text());

    it('shows the list after an install that said Connect, instead of picking one', async () => {
        const { wrapper, connects } = await claw({ installers: [openclaw()] }, card => card.agentKey === 'openclaw' && card.status !== 'ready'
            ? { ...card, recoveryAction: { kind: 'enable_plugin', label: 'Add OR3', instructions: '', requiresConfirmation: true } } : card);
        await see(() => expect(claws(wrapper)).toEqual(['OpenClaw']));
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(wrapper.findAll('[data-pick]')).toHaveLength(2));
        expect(wrapper.get('[data-add-agents]').text()).toBe('Add all (2)');
        expect(connects).toEqual([]);
    });

    it('waits to be asked after an install that didn’t', async () => {
        const { wrapper } = await claw({ installers: [openclaw()] });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(wrapper.get('[data-product=openclaw]').text()).toContain('2 agents'));
        expect(wrapper.find('form').exists()).toBe(false);
        await wrapper.get('[data-open-list]').trigger('click');
        expect(wrapper.findAll('[data-pick]')).toHaveLength(2);
    });

    it('does not silently connect another profile if the chosen one is still unavailable', async () => {
        const connects: unknown[] = [];
        const { session } = await mac({ installers: [openclaw()] }, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/bindings' && message.method === 'POST') connects.push(message.body);
                const answer = await request(message, signal);
                const body = answer.body as { catalog?: Record<string, unknown>[] };
                return body?.catalog ? { ...answer, body: { ...body, catalog: body.catalog.map(card =>
                    card.agentKey === 'openclaw' && card.status === 'ready' ? { ...card, profileId: 'work' } : card) } } : answer;
            };
        });
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'OpenClaw')).toBeTruthy());
        await row(wrapper, 'OpenClaw').get('[data-install]').trigger('click');
        await see(() => expect(session.state.detected.some(c => c.profileId === 'work')).toBe(true));
        await flushPromises();
        expect(connects).toEqual([]);
    });

    it('has one row to install a product that several profiles are waiting for', async () => {
        const { wrapper } = await mac({ installers: [openclaw()] }, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                const answer = await request(message, signal);
                const body = answer.body as { catalog?: Record<string, unknown>[] };
                return body?.catalog ? { ...answer, body: { ...body, catalog: body.catalog.flatMap(card =>
                    card.agentKey === 'openclaw' ? [card, { ...card, profileId: 'work' }] : [card]) } } : answer;
            };
        }).then(() => ({ wrapper: mount(DesktopAgentList, { global: { stubs } }) }));
        await see(() => expect(claws(wrapper)).toEqual(['OpenClaw']));
        expect(wrapper.findAll('[data-install]')).toHaveLength(1);
    });
});

describe('a row in the Mac app', () => {
    const card = {
        agentKey: 'openclaw', profileId: 'default', profileLabel: 'Default', displayName: 'OpenClaw', hostName: 'Mac',
        status: 'missing_prerequisite' as const, billingAccountSummary: '', dataDestinationSummary: '', effectiveAccessSummary: '',
        workingDirectory: { path: '/x', isDefaultSafeDir: true, hostConfirmed: true, accessScopeLabel: '' },
    };
    const action = (kind: 'install' | 'sign_in' | 'enable_plugin' | 'update', label: string) =>
        ({ ...card, recoveryAction: { kind, label, instructions: '', requiresConfirmation: true } });
    const button = (patch: Parameters<typeof action>, app = true, agentKey = 'openclaw') => {
        const wrapper = mount(AgentConnectCard, { props: { card: { ...action(...patch), agentKey }, app, userEnabled: true }, global: { stubs } });
        const main = wrapper.findAll('button').find(item => item.attributes('data-details') === undefined)!;
        return { wrapper, label: main.text(), main };
    };

    it('names the one thing that is missing', () => {
        const install = button(['install', 'Install Hermes']);
        expect(install.label).toBe('Install');
        expect(install.wrapper.get('[role=status]').text()).toBe('Not installed');
        expect(button(['enable_plugin', 'Enable OR3']).wrapper.get('[role=status]').text()).toBe('OR3 plugin required');
        expect(button(['install', 'Finish installing Hermes']).label).toBe('Finish installing');
        expect(button(['sign_in', 'Sign in with Codex'], true, 'codex').label).toBe('Sign in');
        expect(button(['sign_in', 'Finish OpenClaw setup']).label).toBe('Finish installing');
        expect(button(['update', 'Update the Codex adapter']).label).toBe('Update');
        // Outside the Mac app nothing can be installed, so the command is shown instead.
        expect(button(['install', 'Install Hermes'], false).label).toBe('Set up');
    });

    it('keeps the keyboard on the button as Install becomes Cancel', async () => {
        const wrapper = mount(AgentConnectCard, {
            props: { card: action('install', 'Install Hermes'), app: true, userEnabled: true }, attachTo: document.body, global: { stubs },
        });
        wrapper.get<HTMLButtonElement>('[data-install]').element.focus();
        await wrapper.setProps({ install: { agentKey: 'openclaw', phase: 'downloading', sentence: 'Downloading.', canCancel: true } });
        await flushPromises();
        expect(document.activeElement).toBe(wrapper.get('[data-cancel-install]').element);
    });

    it('connects after adding OR3 only when the button said Connect', async () => {
        const plugin = button(['enable_plugin', 'Enable the OR3 plugin']);
        await plugin.main.trigger('click');
        expect(plugin.wrapper.emitted('install')).toEqual([[true]]);
        const install = button(['install', 'Install Hermes']);
        await install.main.trigger('click');
        expect(install.wrapper.emitted('install')).toEqual([[false]]);
    });
});

async function linkedScreenDevice(host: PretendConnector, name: string, method: 'pin' | 'passkey') {
    const access = host.device();
    const outcome = await access.link(await host.startLink(), name).outcome;
    if (!outcome.allowed) throw Error('Could not link test device');
    const session = new DeviceSession(await access.open(outcome.link, new AbortController().signal), {});
    await session.welcome;
    const { challengeId } = await session.ask({ purpose: 'setup' });
    const answer = await session.answer(challengeId, method === 'pin'
        ? { kind: 'pin', pin: '493817' } : { kind: 'passkey', response: {} });
    expect(answer.ok).toBe(true);
    session.close();
}

describe('linking and devices', () => {
    const open = (computerName = 'Office Mac') =>
        mount(AgentTrustedDevicesPanel, { props: { computerName }, attachTo: document.body, global: { stubs } });
    const offerIn = (url: string): LinkOffer => {
        const text = url.split('#offer=')[1]!.replaceAll('-', '+').replaceAll('_', '/');
        return JSON.parse(atob(text)) as LinkOffer;
    };

    it('recovers the link button after an initial device list failure', async () => {
        let reads = 0;
        await mac({}, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/devices' && ++reads === 1) return { status: 503, body: {} };
                return request(message, signal);
            };
        });
        const wrapper = open();
        await see(() => expect(wrapper.find('[data-link-device]').exists()).toBe(true));
        expect(reads).toBe(2);
    });

    it('opens the site with the offer, shows the code, and lists the device', async () => {
        let allow!: (value: boolean) => void;
        const { host, bridge } = await mac({ dialog: () => new Promise<boolean>(resolve => { allow = resolve; }) });
        const wrapper = open();
        await see(() => expect(wrapper.find('[data-link-device]').exists()).toBe(true));
        expect(wrapper.text()).toContain('Only link devices on an OR3 site you trust.');
        // Said before the browser opens.
        await see(() => expect(wrapper.text()).toContain('This opens or3.example in your browser'));
        await wrapper.get('[data-link-device]').trigger('click');
        await see(() => expect(bridge.opened).toHaveLength(1));
        expect(bridge.opened[0]).toContain('https://or3.example/agents/link#offer=');
        expect(wrapper.findAll('.devices__steps li').map(item => item.text())).toEqual([
            'In the browser page that opened on this Mac, sign in and choose Link your device.',
            'On your phone, sign in with the same account and choose Link your device.',
            'Compare the six digits on both screens before allowing access on this Mac.',
        ]);
        expect(wrapper.text()).toContain('Request expires at');
        const qr = wrapper.get('.devices__qr');
        expect(qr.attributes('alt')).toContain('or3.example/agents/pair');
        // Exact public URL, independent of the offer and the device.
        expect(decodeURIComponent(qr.attributes('src')!)).toBe(
            'data:image/svg+xml,' + renderSVG('https://or3.example/agents/pair', { border: 4, ecc: 'M' }));

        const attempt = host.device().link(offerIn(bridge.opened[0]!), 'Safari on iPad');
        const code = await attempt.code;
        await see(() => expect(wrapper.text()).toContain(code));
        expect(wrapper.find('.devices__qr').exists()).toBe(false);
        expect(wrapper.text()).toContain('Safari on iPad');
        expect(wrapper.text()).toContain('choose Allow');
        // The page has no Allow of its own: only the dialog can say yes.
        expect(wrapper.findAll('button').map(item => item.text())).not.toContain('Allow');
        allow(true);
        await see(() => expect(wrapper.find('[aria-label="Linked devices"]').text()).toContain('Safari on iPad'));
        expect(wrapper.text()).toContain('Safari on iPad is linked.');
        // Off is how every device starts, so only a device that can approve says so.
        expect(wrapper.text()).not.toContain('Can approve');
        expect(wrapper.text()).not.toContain('Only link devices on an OR3 site you trust.');
    });

    it('allows a blocked device again, removes after asking, and stops everything', async () => {
        const { host } = await mac();
        const linkOne = async (name: string) => {
            const offer = await host.startLink();
            await host.device().link(offer, name).outcome;
        };
        await linkOne('Work laptop');
        await linkOne('Kitchen tablet');
        host.block(host.devices()[0]!.deviceId);
        const wrapper = open();
        await see(() => expect(wrapper.findAll('li')).toHaveLength(2));
        const blocked = wrapper.get('.devices__row:has([data-allow-again])');
        expect(blocked.get('[data-access]').text()).toContain('Blocked after too many wrong PINs');
        await blocked.get('.devices__name').trigger('click');
        expect(blocked.get('[data-access]').attributes('aria-expanded')).toBe('true');
        expect(wrapper.text()).not.toContain('passkey every time');
        await blocked.get('[data-access]').trigger('click');
        await wrapper.get('[data-allow-again]').trigger('click');
        await see(() => expect(wrapper.find('[data-allow-again]').exists()).toBe(false));

        expect(wrapper.find('[data-remove]').exists()).toBe(false);
        await wrapper.findAll('[data-access]')[0]!.trigger('click');
        await wrapper.get('[data-remove]').trigger('click');
        expect(host.devices()).toHaveLength(2);
        // The keyboard lands on the harmless choice, not back at the top of the page.
        await see(() => expect(document.activeElement?.textContent?.trim()).toBe('Keep'));
        await wrapper.get('[data-confirm-remove]').trigger('click');
        await see(() => expect(wrapper.findAll('li')).toHaveLength(1));
        expect(wrapper.text()).toContain('can’t be taken back');
        // On to the device that is left.
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-access]').element));

        // Escape answers the question, and goes no further than that.
        const outside = vi.fn();
        document.addEventListener('keydown', outside);
        cleanups.push(() => document.removeEventListener('keydown', outside));
        await wrapper.get('[data-stop-all]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-keep-all]').element));
        await wrapper.get('[data-keep-all]').trigger('keydown', { key: 'Escape' });
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-stop-all]').element));
        expect(outside).not.toHaveBeenCalled();

        await wrapper.get('[data-stop-all]').trigger('click');
        await wrapper.get('[data-confirm-stop]').trigger('click');
        await see(() => expect(wrapper.text()).toContain('All access stopped.'));
        expect(host.devices()).toHaveLength(0);
    });

    it('leaves opening the page to the person when OR3 was started from a terminal', async () => {
        const { host } = await mac();
        Reflect.deleteProperty(window, DESKTOP_BRIDGE_KEY);
        vi.stubGlobal('location', { protocol: 'http:', origin: 'http://127.0.0.1:3000' });
        terminal.host = true;
        const opened = vi.spyOn(window, 'open').mockReturnValue(null);
        cleanups.push(() => opened.mockRestore());
        const wrapper = open();
        await see(() => expect(wrapper.find('[data-link-device]').exists()).toBe(true));
        await wrapper.get('[data-link-device]').trigger('click');
        await see(() => expect(wrapper.find('[data-open-page]').exists()).toBe(true));
        expect(wrapper.find('.devices__qr').exists()).toBe(false);
        expect(opened).not.toHaveBeenCalled();
        await wrapper.get('[data-open-page]').trigger('click');
        await see(() => expect(opened).toHaveBeenCalledTimes(1));
        expect(String(opened.mock.calls[0]![0])).toContain('http://127.0.0.1:3000/agents/link#offer=');
        await wrapper.get('[data-cancel-link]').trigger('click');
        await see(() => expect(wrapper.text()).toContain('Linking was cancelled.'));
        expect(host.devices()).toHaveLength(0);
    });

    it('sets the time for this browser and hides approvals until it has a passkey', async () => {
        const { host } = await mac();
        await linkedScreenDevice(host, 'Safari on iPhone', 'pin');
        const wrapper = open();
        await see(() => expect(wrapper.find('[data-access]').exists()).toBe(true));
        await wrapper.get('[data-access]').trigger('click');
        expect(wrapper.text()).toContain('Use a passkey');
        expect(wrapper.text()).not.toContain('Approvals from this device');
        expect(wrapper.findAll('option').map(item => item.text())).toEqual([
            '15 minutes', '30 minutes', '1 hour', '6 hours', '12 hours', '24 hours',
        ]);
        expect(wrapper.get<HTMLSelectElement>('select').element.value).toBe('15');
        await wrapper.get('select').setValue('360');
        await see(() => expect(host.devices()[0]!.unlockMinutes).toBe(360));
    });

    it('keeps at least one agent for a device and sends each switch to the connector', async () => {
        const { host } = await mac();
        await linkedScreenDevice(host, 'Work laptop', 'passkey');
        const wrapper = open();
        await see(() => expect(wrapper.find('[data-access]').exists()).toBe(true));
        await wrapper.get('[data-access]').trigger('click');
        const boxes = () => wrapper.findAll<HTMLInputElement>('fieldset input');
        await see(() => expect(boxes()).toHaveLength(2));
        await boxes()[1]!.setValue(false);
        await see(() => expect(host.devices()[0]!.agentIds).toHaveLength(1));
        // The last agent left can't be unticked.
        await see(() => expect(boxes().map(box => box.element.disabled)).toEqual([true, false]));
        // Two quick presses both count, and both show before the connector has answered.
        await boxes()[1]!.setValue(true);
        await wrapper.findAll('[role=switch]')[1]!.trigger('click');
        expect(boxes().map(box => box.element.checked)).toEqual([true, true]);
        expect(wrapper.findAll('[role=switch]')[1]!.attributes('aria-checked')).toBe('true');
        await see(() => expect(host.devices()[0]!.agentIds).toHaveLength(2));
        await see(() => expect(host.devices()[0]!.lockReading).toBe(true));
    });
});

describe('a change waiting for macOS', () => {
    it('doesn’t hold up a change to another device', async () => {
        let answer!: (value: boolean) => void;
        let asks = 0;
        const { host } = await mac({ dialog: () => ++asks < 3 ? Promise.resolve(true) : new Promise<boolean>(resolve => { answer = resolve; }) });
        for (const name of ['Work laptop', 'Kitchen tablet']) await linkedScreenDevice(host, name, 'passkey');
        const wrapper = mount(AgentTrustedDevicesPanel, { attachTo: document.body, global: { stubs } });
        await see(() => expect(wrapper.findAll('[data-access]')).toHaveLength(2));
        await wrapper.findAll('[data-access]')[0]!.trigger('click');
        await wrapper.findAll('[role=switch]')[0]!.trigger('click');
        await see(() => expect(wrapper.text()).toContain('Answer the question on this Mac.'));
        // Not shown as on before a person has said yes.
        expect(wrapper.findAll('[role=switch]')[0]!.attributes('aria-checked')).toBe('false');
        await wrapper.findAll('[data-access]')[1]!.trigger('click');
        await wrapper.findAll('[role=switch]')[1]!.trigger('click');
        await see(() => expect(host.devices().filter(device => device.lockReading)).toHaveLength(1));
        answer(true);
        await see(() => expect(host.devices().filter(device => device.approvals)).toHaveLength(1));
    });
});

describe('Mac app settings', () => {
    it('publishes only a ready private address and keeps sharing behind a confirmation', async () => {
        const { bridge } = await mac();
        const origin = 'https://127.0.0.1:48123';
        bridge.servers.set(origin, { old: false, managedLocal: true, workspaceAgents: true });
        await bridge.server({ action: 'signIn', address: origin });
        bridge.manageLocalServer = async () => 'ok';
        let state = 'off', mode = 'off';
        let approval: { id: string; name: string; code: string } | undefined;
        const devices: { id: string; name: string; hostname: string }[] = [];
        const remote = vi.fn(async (action: string) => {
            if (action === 'enable') state = 'authorizing';
            if (action === 'approve') approval = undefined;
            if (action === 'shared' || action === 'private') mode = action;
            if (action === 'invite') throw new Error('Dashboard did not open');
            const ready = state === 'ready';
            return { mode, state, devices: [...devices], approval, sharedAvailable: ready, pairing: ready && !devices.length, keepAwake: false,
                origin: ready ? 'https://m-0123456789ab.or3.chat' : undefined };
        });
        Object.assign(bridge, { remoteAccess: remote });
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.find('[data-remote-access]').exists()).toBe(true));
        expect(wrapper.get('[data-server-actions]').attributes('aria-expanded')).toBe('false');
        const entry = wrapper.get<HTMLButtonElement>('[data-remote-access]');
        expect(entry.isVisible()).toBe(true);
        entry.element.focus();
        await entry.trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-remote-back]').element));
        expect(wrapper.find('[data-server-actions]').exists()).toBe(false);
        await wrapper.get('[data-remote-back]').trigger('keydown', { key: 'Escape' });
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-remote-access]').element));
        expect(wrapper.get('[data-server-actions]').attributes('aria-expanded')).toBe('false');
        await wrapper.get('[data-server-actions]').trigger('click');
        await wrapper.get('[data-remote-access]').trigger('click');
        await see(() => expect(wrapper.find('[data-remote-enable]').exists()).toBe(true));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        cleanups.push(() => vi.useRealTimers());
        await wrapper.get('[data-remote-enable]').trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('Finish connecting');
        expect(wrapper.find('[data-copy-remote], img').exists()).toBe(false);
        mode = 'private';
        state = 'connecting';
        await vi.advanceTimersByTimeAsync(1500);
        expect(wrapper.text()).toContain('Connecting');
        expect(wrapper.find('[data-copy-remote], img').exists()).toBe(false);
        state = 'ready';
        await vi.advanceTimersByTimeAsync(1500);
        expect(wrapper.get('[data-copy-remote]').text()).toContain('Copy remote link');
        expect(wrapper.get('img').attributes('alt')).toContain('m-0123456789ab.or3.chat');
        approval = { id: 'request', name: 'Safari on iPhone', code: '654321' };
        await vi.advanceTimersByTimeAsync(1500);
        await wrapper.findAll('button').find(item => item.text() === 'Allow')!.trigger('click');
        await flushPromises();
        const list = wrapper.get('[aria-label="Your devices"]');
        expect(list.get('[role=status]').text()).toContain('Pairing Safari on iPhone');
        expect(list.text()).not.toContain('Pair a device');
        devices.push({ id: 'paired', name: 'Safari on iPhone', hostname: 'm-0123456789ab.or3.chat' });
        await vi.advanceTimersByTimeAsync(500);
        expect(list.text()).not.toContain('Pairing');
        expect(list.get('[aria-label="Remove Safari on iPhone"]').isVisible()).toBe(true);
        devices.push({ id: 'custom', name: 'Safari on iPhone', hostname: 'studio.or3.chat' });
        await vi.advanceTimersByTimeAsync(5000);
        expect(list.text()).toContain('m-0123456789ab.or3.chat');
        expect(list.text()).toContain('studio.or3.chat');
        const remove = '[aria-label="Remove Safari on iPhone from studio.or3.chat"]';
        await list.get(remove).trigger('click');
        await list.get(remove).trigger('click');
        await flushPromises();
        expect(remote).toHaveBeenCalledWith('revoke', 'custom');
        await wrapper.get('[data-remote-invite]').trigger('click');
        expect(wrapper.text()).toContain('Enable sharing');
        expect(remote.mock.calls.map(([action]) => action)).not.toContain('shared');
        await wrapper.get('[data-confirm-share]').trigger('click');
        await flushPromises();
        expect(remote.mock.calls.slice(-2).map(([action]) => action)).toEqual(['shared', 'invite']);
        expect(wrapper.get('[role=alert]').text()).toContain('Sharing is on');
        state = 'connecting';
        await vi.advanceTimersByTimeAsync(5000);
        expect(wrapper.find('[data-remote-invite]').exists()).toBe(false);
        await wrapper.get('[data-remote-private]').trigger('click');
        expect(mode).toBe('private');
    });

    it.each(['ok', 'failed'] as const)('only confirms the most recent clipboard action in Remote access (%s)', async outcome => {
        const { bridge } = await mac();
        const origin = 'https://127.0.0.1:48123';
        bridge.servers.set(origin, { old: false, managedLocal: true, workspaceAgents: true });
        await bridge.server({ action: 'signIn', address: origin });
        const copy = Promise.withResolvers<typeof outcome>();
        const local = vi.fn(() => copy.promise);
        bridge.manageLocalServer = local;
        const remote = vi.fn(async () => ({
            mode: 'private', state: 'ready', devices: [], pairing: true, keepAwake: false,
            origin: 'https://m-0123456789ab.or3.chat',
        }));
        Object.assign(bridge, { remoteAccess: remote });
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.find('[data-copy-remote]').exists()).toBe(true));
        await wrapper.get('[data-remote-access]').trigger('click');
        await flushPromises();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        cleanups.push(() => vi.useRealTimers());
        const copyRemote = wrapper.get('[data-copy-remote]');
        const copyLocal = wrapper.findAll('button').find(item => item.text().includes('Copy local URL'))!;
        await copyRemote.trigger('click');
        await flushPromises();
        expect(copyRemote.text()).toBe('Copied');
        expect(wrapper.text()).toContain('Remote link copied.');
        await vi.advanceTimersByTimeAsync(500);
        await copyLocal.trigger('click');
        expect(copyLocal.text()).toContain('Copying…');
        expect(wrapper.text()).not.toContain('Remote link copied.');
        copy.resolve(outcome);
        await flushPromises();
        expect(local).toHaveBeenCalledWith('copy');
        expect(copyRemote.text()).toBe('Copy remote link');
        if (outcome === 'ok') {
            expect(copyLocal.text()).toContain('Copied');
            expect(wrapper.text()).toContain('Server address copied.');
            await vi.advanceTimersByTimeAsync(1500);
            expect(copyLocal.text()).toContain('Copied');
            await copyRemote.trigger('click');
            await flushPromises();
            expect(wrapper.text()).not.toContain('Server address copied.');
            expect(copyLocal.text()).toContain('Copy local URL');
            remote.mockRejectedValueOnce(new Error('Clipboard busy'));
            await copyRemote.trigger('click');
            await flushPromises();
            expect(copyRemote.text()).toBe('Copy remote link');
            expect(wrapper.text()).not.toContain('Remote link copied.');
            expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t copy');
            await copyLocal.trigger('click');
            await flushPromises();
            expect(copyLocal.text()).toContain('Copied');
        } else {
            expect(wrapper.text()).not.toContain('Server address copied.');
            expect(wrapper.get('[role=alert]').text()).toContain('Try again');
            await copyRemote.trigger('click');
            await flushPromises();
            expect(copyRemote.text()).toBe('Copied');
        }
        expect(wrapper.find('[role=alert]').exists()).toBe(false);

        // Clipboard feedback must not dismiss unrelated server failures.
        await wrapper.get('[data-remote-back]').trigger('click');
        await wrapper.get('[data-server-actions]').trigger('click');
        local.mockRejectedValueOnce(new Error('Backup unavailable'));
        await wrapper.get('[data-local=backup]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t reach');
        const serverCopy = wrapper.get('[data-copy-remote]');
        await serverCopy.trigger('click');
        await flushPromises();
        expect(serverCopy.text()).toBe('Copied');
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t reach');
    });

    it.each(['authorizing', 'ready'])('keeps an unconfirmed Mac action visible through passive status polls (%s)', async state => {
        const { bridge } = await mac();
        const origin = 'https://127.0.0.1:48123';
        bridge.servers.set(origin, { old: false, managedLocal: true, workspaceAgents: true });
        await bridge.server({ action: 'signIn', address: origin });
        bridge.manageLocalServer = async () => 'ok';
        const ready = state === 'ready';
        const remote = vi.fn(async (action: string) => {
            if (action === 'disable' || action === 'copy') throw new Error('No confirmation');
            return { mode: ready ? 'private' : 'off', state, devices: [], pairing: ready,
                sharedAvailable: false, keepAwake: false, origin: ready ? 'https://m-0123456789ab.or3.chat' : undefined };
        });
        Object.assign(bridge, { remoteAccess: remote });
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.find('[data-remote-access]').exists()).toBe(true));
        await wrapper.get('[data-remote-access]').trigger('click');
        await flushPromises();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        cleanups.push(() => vi.useRealTimers());
        const action = ready ? wrapper.get('[data-copy-remote]') : wrapper.findAll('button').find(b => b.text() === 'Cancel')!;
        await action.trigger('click');
        await flushPromises();
        const alert = wrapper.get('[role=alert]');
        const text = alert.text();
        const before = remote.mock.calls.length;
        await vi.advanceTimersByTimeAsync(4500);
        expect(remote.mock.calls.slice(before).map(([name]) => name)).toEqual(['status', 'status', 'status']);
        expect(wrapper.find('[role=alert]').exists()).toBe(true);
        expect(wrapper.get('[role=alert]').element).toBe(alert.element);
        expect(wrapper.text().split(text)).toHaveLength(2);
        remote.mockRejectedValueOnce(new Error('Status unavailable'));
        await vi.advanceTimersByTimeAsync(1500);
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t reach');
        await vi.advanceTimersByTimeAsync(1500);
        expect(wrapper.get('[role=alert]').text()).toBe(text);
        remote.mockResolvedValueOnce({ mode: ready ? 'private' : 'off', state: ready ? 'ready' : 'off',
            sharedAvailable: false, keepAwake: false, pairing: ready, devices: [],
            origin: ready ? 'https://m-0123456789ab.or3.chat' : undefined });
        await action.trigger('click');
        await flushPromises();
        expect(wrapper.find('[role=alert]').exists()).toBe(false);
        if (ready) expect(action.text()).toBe('Copied');
        else expect(wrapper.find('[data-remote-enable]').exists()).toBe(true);
    });

    it('shows native controls only for a managed server and serializes the actions', async () => {
        const { bridge } = await mac();
        const origin = 'https://127.0.0.1:48123';
        bridge.servers.set(origin, { old: false, managedLocal: true, workspaceAgents: true });
        await bridge.server({ action: 'signIn', address: origin });
        let finish!: (value: 'ok' | 'failed' | 'restore-restart') => void;
        const manage = vi.fn(() => new Promise<'ok' | 'failed' | 'restore-restart'>(resolve => { finish = resolve; }));
        bridge.manageLocalServer = manage;
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.find('[data-local=credentials]').exists()).toBe(true));
        const disclosure = wrapper.get('[data-server-actions]');
        expect(disclosure.attributes('aria-expanded')).toBe('false');
        const actions = wrapper.get('[aria-label="Local server controls"]');
        expect(actions.attributes('id')).toBe(disclosure.attributes('aria-controls'));
        expect(actions.isVisible()).toBe(false);
        await disclosure.trigger('click');
        expect(disclosure.attributes('aria-expanded')).toBe('true');
        expect(actions.isVisible()).toBe(true);
        expect(actions.get('[data-local=backup]').text()).toContain('encrypted backup');
        expect(actions.get('[data-local=restore]').text()).toContain('this installation and its Keychain');
        expect(actions.get('[data-forget-server]').text()).toContain('keep local files');
        const admin = actions.get<HTMLButtonElement>('[data-local=admin]');
        admin.element.focus();
        await admin.trigger('keydown', { key: 'Escape' });
        expect(actions.isVisible()).toBe(false);
        expect(document.activeElement).toBe(disclosure.element);
        await disclosure.trigger('click');
        const serverRequest = vi.spyOn(bridge, 'server');
        await wrapper.get('[data-local=copy]').trigger('click');
        expect(manage).toHaveBeenCalledWith('copy');
        expect(wrapper.get('[data-local=copy]').text()).toBe('Copying…');
        expect(wrapper.get('[data-switch-server]').attributes('disabled')).toBeDefined();
        expect(wrapper.get('[data-local=admin]').attributes('disabled')).toBeDefined();
        finish('ok');
        await see(() => expect(wrapper.text()).toContain('Server address copied'));
        expect(serverRequest).not.toHaveBeenCalled();
        serverRequest.mockRestore();
        await wrapper.get('[data-local=restore]').trigger('click');
        finish('failed');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t restore'));
        expect(manage).toHaveBeenLastCalledWith('restore');
        await wrapper.get('[data-local=restore]').trigger('click');
        finish('restore-restart');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('Backup restored. Restart OR3'));
    });
    it('hides local controls for a manually selected loopback address', async () => {
        const { bridge } = await mac();
        const origin = 'https://127.0.0.1:48123';
        bridge.servers.set(origin, { old: false });
        await bridge.server({ action: 'signIn', address: origin });
        bridge.manageLocalServer = async () => 'ok';
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.text()).toContain('127.0.0.1'));
        expect(wrapper.find('[data-local]').exists()).toBe(false);
        expect(wrapper.find('.desktop-settings__server [data-forget-server]').exists()).toBe(true);
        expect(wrapper.find('[data-server-actions]').exists()).toBe(false);
    });
    it('saves a switch', async () => {
        const { bridge } = await mac();
        const wrapper = mountIn(DesktopSettings);
        expect(wrapper.get('[data-setting=startAtLogin]').attributes('disabled')).toBeDefined();
        await see(() => expect(wrapper.get('[data-setting=startAtLogin]').attributes('disabled')).toBeUndefined());
        await wrapper.get('[data-setting=startAtLogin]').trigger('click');
        await see(async () => expect((await bridge.settings()).startAtLogin).toBe(true));
    });

    it('opts in to the shortcut and private notification details independently of reply timing', async () => {
        const { bridge } = await mac();
        const wrapper = mountIn(DesktopSettings);
        const toggle = wrapper.get('[data-setting=agentNotifications]');
        await see(() => expect(toggle.attributes('disabled')).toBeUndefined());
        expect(await bridge.settings()).toMatchObject({ agentNotifications: false, quickChat: false, notificationDetails: false, replyNotifications: 'long' });
        expect(wrapper.find('[data-setting=replyNotifications]').exists()).toBe(false);
        expect(wrapper.find('[data-setting=notificationDetails]').exists()).toBe(false);
        await toggle.trigger('click');
        await see(() => expect(toggle.attributes('aria-checked')).toBe('true'));
        const choice = wrapper.get('[data-setting=replyNotifications]');
        await see(() => expect(choice.attributes('disabled')).toBeUndefined());
        await choice.setValue('never');
        await wrapper.get('[data-setting=quickChat]').trigger('click');
        const key = wrapper.get('select[aria-label="New agent chat shortcut"]');
        await see(() => expect(wrapper.get('[data-setting=quickChat]').attributes('aria-checked')).toBe('true'));
        expect((key.element as HTMLSelectElement).value).toBe('option-space');
        await key.setValue('control-shift-space');
        await see(async () => expect((await bridge.settings()).quickChatKey).toBe('control-shift-space'));
        vi.spyOn(bridge, 'settings').mockRejectedValueOnce(new Error('shortcut occupied'));
        await key.setValue('option-space');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('unavailable'));
        expect((key.element as HTMLSelectElement).value).toBe('control-shift-space');
        await wrapper.get('[data-setting=notificationDetails]').trigger('click');
        await see(async () => expect(await bridge.settings()).toMatchObject({ quickChat: true, notificationDetails: true, replyNotifications: 'never' }));
    });

    it('only asks for notification permission on request and restores the switch if refused', async () => {
        const { bridge } = await mac();
        const read = bridge.settings.bind(bridge);
        const changes = vi.spyOn(bridge, 'settings').mockImplementation(async change => {
            if (change?.agentNotifications) throw new Error('denied');
            return read(change);
        });
        const wrapper = mountIn(DesktopSettings);
        const toggle = wrapper.get('[data-setting=agentNotifications]');
        await see(() => expect(toggle.attributes('disabled')).toBeUndefined());
        expect(changes.mock.calls.some(([change]) => change?.agentNotifications)).toBe(false);
        await toggle.trigger('click');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('System Settings'));
        expect(toggle.attributes('aria-checked')).toBe('false');
        expect(wrapper.find('[data-setting=replyNotifications]').exists()).toBe(false);
    });

    it('signs in, names the server, and removes it again', async () => {
        const { bridge } = await mac();
        const wrapper = mountIn(DesktopSettings);
        await see(() => expect(wrapper.find('[data-sign-in]').exists()).toBe(true));
        expect(wrapper.text()).toContain('No account');
        await wrapper.get('[data-sign-in]').trigger('click');
        await see(() => expect(wrapper.find('[data-forget-server]').exists()).toBe(true));
        expect(wrapper.text()).toContain('or3.example');
        await wrapper.get('[data-forget-server]').trigger('click');
        await see(() => expect(wrapper.find('[data-sign-in]').exists()).toBe(true));
        expect(bridge.asked.map(item => item.action)).toContain('forget');
    });
});

describe('the first screen and the server', () => {
    const open = async (hash = '', prepare?: (bridge: PretendDesktop) => void | Promise<void>) => {
        const { bridge } = await mac();
        await prepare?.(bridge);
        return { bridge, wrapper: mountIn(DesktopScreen, hash) };
    };
    const title = (wrapper: VueWrapper) => wrapper.find('.desktop-screen__title').exists() ? wrapper.get('.desktop-screen__title').text() : '';

    it('opens on signing in, then on the chats once somebody goes on without an account', async () => {
        const { bridge, wrapper } = await open();
        await see(() => expect(wrapper.find('[data-sign-in]').exists()).toBe(true));
        expect(wrapper.find('[data-settings]').exists()).toBe(false);
        expect(needsSignIn()).toBe(true);
        await wrapper.get('[data-without-account]').trigger('click');
        await see(() => expect(wrapper.vm.$route.path).toBe('/'));
        expect(needsSignIn()).toBe(false);
        expect(bridge.asked.every(item => item.action === 'status')).toBe(true);
    });

    it('signs in from the first screen, and asks again once the server is removed', async () => {
        const { bridge, wrapper } = await open();
        await see(() => expect(wrapper.find('[data-sign-in]').exists()).toBe(true));
        await wrapper.get('[data-sign-in]').trigger('click');
        await see(() => expect(title(wrapper)).toBe('Agents'));
        expect(wrapper.get('[data-workspace]').attributes('aria-label')).toBe('Close');
        await wrapper.get('[data-workspace]').trigger('click');
        await see(() => expect(bridge.asked.map(item => item.action)).toContain('open'));
        expect(needsSignIn()).toBe(false);

        await wrapper.get('[data-settings]').trigger('click');
        await see(() => expect(wrapper.find('[data-forget-server]').exists()).toBe(true));
        // None were ever made here.
        expect(wrapper.find('[data-chats]').exists()).toBe(false);
        await wrapper.get('[data-forget-server]').trigger('click');
        await see(() => expect(wrapper.find('[data-without-account]').exists()).toBe(true));
        expect(needsSignIn()).toBe(true);
    });

    it('goes to another server and back from the first screen', async () => {
        const { wrapper } = await open();
        await see(() => expect(wrapper.find('[data-own-server]').exists()).toBe(true));
        await wrapper.get('[data-own-server]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('input').element));
        await wrapper.get('[data-back]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-own-server]').element));
    });

    it('looks only after Use your own server and checks the chosen local address before signing in', async () => {
        const origins = ['http://127.0.0.1:3000', 'http://127.0.0.1:3100'];
        const discover = vi.fn(async () => origins);
        const { bridge, wrapper } = await open('', bridge => {
            bridge.localServers = discover;
            for (const origin of origins) bridge.servers.set(origin, { old: false });
        });
        await see(() => expect(wrapper.find('[data-own-server]').exists()).toBe(true));
        expect(discover).not.toHaveBeenCalled();
        await wrapper.get('[data-own-server]').trigger('click');
        await see(() => expect(wrapper.findAll('[data-local-server]').map(row => row.text())).toEqual(['127.0.0.1:3000', '127.0.0.1:3100']));
        expect(bridge.asked.every(request => request.action === 'status')).toBe(true);
        await wrapper.findAll('[data-local-server]')[1]!.trigger('click');
        await see(() => expect(title(wrapper)).toBe('Agents'));
        expect(bridge.asked.filter(request => request.action !== 'status')).toEqual([
            { action: 'check', address: origins[1] }, { action: 'signIn', address: origins[1] },
        ]);
    });

    it('only offers local setup after choosing Use your own server', async () => {
        const read = vi.fn(async () => 'absent' as const);
        const { bridge, wrapper } = await open('', bridge => {
            bridge.localServers = async () => [];
            bridge.localServer = read;
            bridge.startLocalServer = vi.fn();
        });
        await see(() => expect(wrapper.find('[data-own-server]').exists()).toBe(true));
        expect(read).not.toHaveBeenCalled();
        await wrapper.get('[data-own-server]').trigger('click');
        await see(() => expect(wrapper.get('[data-start-local-server]').text()).toContain('Create local server'));
        expect(bridge.startLocalServer).not.toHaveBeenCalled();
    });

    it('offers discovery and local setup from Switch server with or3.chat already selected', async () => {
        const cloud = 'https://or3.chat';
        const local = 'https://127.0.0.1:48123';
        const discover = vi.fn(async () => ['http://127.0.0.1:3001']);
        const { bridge, wrapper } = await open('#or3-mac=settings&server', async bridge => {
            bridge.servers.set(cloud, { old: false });
            await bridge.server({ action: 'signIn', address: cloud });
            bridge.localServers = discover;
            bridge.localServer = async () => 'absent';
            bridge.servers.set(local, { old: false, managedLocal: true });
            bridge.startLocalServer = vi.fn(() => bridge.server({ action: 'signIn', address: local }));
        });
        await see(() => expect(wrapper.find('[data-forget-server]').exists()).toBe(true));
        expect(discover).not.toHaveBeenCalled();
        await wrapper.get('[data-switch-server]').trigger('click');
        await see(() => expect(wrapper.get('[data-start-local-server]').text()).toContain('Create local server'));
        expect(wrapper.get('[data-local-server]').text()).toContain('127.0.0.1:3001');
        expect(bridge.startLocalServer).not.toHaveBeenCalled();
        expect((await bridge.settings()).siteOrigin).toBe(cloud);
        await wrapper.get('[data-start-local-server]').trigger('click');
        await see(() => expect(title(wrapper)).toBe('Agents'));
        expect(bridge.startLocalServer).toHaveBeenCalledTimes(1);
        expect((await bridge.settings()).siteOrigin).toBe(local);
        expect(bridge.asked.some(request => request.action === 'forget')).toBe(false);
    });

    it('keeps the saved workspace when a local switch fails or is cancelled', async () => {
        const { bridge, wrapper } = await open('#or3-mac=server&server', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.localServers = async () => [];
            bridge.localServer = async () => 'stopped';
            bridge.startLocalServer = async () => ({ ...await bridge.server(), problem: 'unreachable' });
        });
        await see(() => expect(wrapper.get('[data-start-local-server]').text()).toContain('Start local server'));
        await wrapper.get('[data-start-local-server]').trigger('click');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t start'));
        let finish!: () => void;
        bridge.startLocalServer = () => new Promise(resolve => {
            finish = () => resolve({ origin: 'https://127.0.0.1:48123', old: false, inUse: true });
        });
        await wrapper.get('[data-start-local-server]').trigger('click');
        await wrapper.get('[data-cancel-sign-in]').trigger('click');
        finish();
        await flushPromises();
        expect(wrapper.find('[data-start-local-server]').exists()).toBe(true);
        await wrapper.get('[data-back]').trigger('click');
        await see(() => expect(title(wrapper)).toBe('Settings'));
        expect(bridge.asked).toContainEqual({ action: 'cancelServer' });
        expect(await bridge.server()).toMatchObject({ origin: 'https://or3.example', inUse: true });
    });

    it('omits the selected server and still lists other local servers', async () => {
        const selected = 'https://127.0.0.1:48123';
        const { wrapper } = await open('#or3-mac=server&server', async bridge => {
            bridge.servers.set(selected, { old: false, managedLocal: true });
            await bridge.server({ action: 'signIn', address: selected });
            bridge.localServers = async () => [selected, 'http://127.0.0.1:3001'];
            bridge.localServer = async () => 'running';
            bridge.startLocalServer = () => bridge.server();
        });
        await see(() => expect(wrapper.findAll('[data-local-server]').map(row => row.text())).toEqual(['127.0.0.1:3001']));
        expect(wrapper.find('[data-start-local-server]').exists()).toBe(false);
        expect(wrapper.find('[data-usual-server]').exists()).toBe(true);
    });

    it('keeps discovery and manual entry available if local startup fails', async () => {
        const { wrapper } = await open('#or3-mac=server', bridge => {
            bridge.localServers = async () => ['http://127.0.0.1:3000'];
            bridge.localServer = async () => 'stopped';
            bridge.startLocalServer = async () => { throw new Error('private detail'); };
        });
        await see(() => expect(wrapper.find('[data-start-local-server]').exists()).toBe(true));
        await wrapper.get('input').setValue('or3.example');
        await wrapper.get('[data-start-local-server]').trigger('click');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('local server'));
        expect(wrapper.text()).not.toContain('private detail');
        expect(wrapper.find('[data-local-server]').exists()).toBe(true);
        expect(wrapper.get('input').element.value).toBe('or3.example');
        await wrapper.get('form').trigger('submit');
        await see(() => expect(title(wrapper)).toBe('Agents'));
    });

    it('keeps a typed address through refresh and a local server disappearing', async () => {
        const discover = vi.fn(async () => ['http://127.0.0.1:3000']).mockResolvedValueOnce([]);
        const { bridge, wrapper } = await open('#or3-mac=server', bridge => { bridge.localServers = discover; });
        await see(() => expect(wrapper.text()).toContain('No OR3 server found'));
        await wrapper.get('input').setValue('or3.example');
        await wrapper.get('[data-refresh-local]').trigger('click');
        await see(() => expect(wrapper.find('[data-local-server]').exists()).toBe(true));
        await wrapper.get('[data-local-server]').trigger('click');
        await see(() => expect(wrapper.get('[role=alert]').text()).toContain('Can’t reach 127.0.0.1:3000'));
        expect(wrapper.get('input').element.value).toBe('or3.example');
        expect(bridge.asked.some(request => request.action === 'signIn')).toBe(false);
        await wrapper.get('form').trigger('submit');
        await see(() => expect(title(wrapper)).toBe('Agents'));
    });

    it('ignores discovery after Back and allows manual sign-in if the next lookup fails', async () => {
        let finish!: (origins: string[]) => void;
        const discover = vi.fn<() => Promise<string[]>>()
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
            .mockRejectedValueOnce(new Error('Unavailable'));
        const { wrapper } = await open('#or3-mac=server', bridge => { bridge.localServers = discover; });
        await see(() => expect(wrapper.text()).toContain('Looking for OR3'));
        await wrapper.get('[data-back]').trigger('click');
        await see(() => expect(wrapper.find('[data-own-server]').exists()).toBe(true));
        await wrapper.get('[data-own-server]').trigger('click');
        await see(() => expect(wrapper.text()).toContain('Couldn’t check this Mac'));
        finish(['http://127.0.0.1:3000']);
        await flushPromises();
        expect(wrapper.find('[data-local-server]').exists()).toBe(false);
        await wrapper.get('input').setValue('or3.example');
        await wrapper.get('form').trigger('submit');
        await see(() => expect(title(wrapper)).toBe('Agents'));
    });

    it('offers signing in from the account menu of the chats, then the way to the workspace', async () => {
        const { bridge } = await mac();
        const item = mountIn(DesktopAccountItem);
        await see(() => expect(item.get('[data-desktop-account]').classes()).not.toContain('invisible'));
        expect(item.text()).toBe('Sign in');
        await item.get('[data-desktop-account]').trigger('click');
        await see(() => expect(item.vm.$route.fullPath).toBe(SCREEN_PATH + '#or3-mac=sign-in'));

        await bridge.server({ action: 'signIn' });
        const signedIn = mountIn(DesktopAccountItem);
        await see(() => expect(signedIn.text()).toBe('or3.example'));
        await signedIn.get('[data-desktop-account]').trigger('click');
        await see(() => expect(bridge.asked.map(asked => asked.action)).toContain('open'));
    });

    it('starts a fresh conversation from the Mac shortcut without losing the previous chat', async () => {
        const { session } = await mac();
        quickChatAsked.value = true;
        const wrapper = mountIn(DesktopAgentsPage, '#or3-mac=agents&quick');
        await wrapper.vm.$router.isReady();
        const codex = session.state.bindings.find(binding => binding.agentKey === 'codex')!;
        const previous = await session.newSession(codex.id);
        if (!previous.ok) throw new Error(previous.error);
        session.setDraft(previous.threadId, { text: 'Keep me', attachments: [], largeTexts: [] });
        const button = () => row(wrapper, 'Codex')?.findAll('[data-open-chat]').find(item => item.attributes('aria-label') === 'New chat with Codex');
        await see(() => expect(button()).toBeDefined());
        openAgentThread.mockClear();
        await button()!.trigger('click');
        await see(() => expect(openAgentThread).toHaveBeenCalledWith(expect.any(String), true));
        expect(openAgentThread).not.toHaveBeenCalledWith(previous.threadId, true);
        expect(session.state.threads.some(thread => thread.id === previous.threadId)).toBe(true);
        expect(session.draft(previous.threadId)?.text).toBe('Keep me');
    });

    it('starts an offer directly from the menu, reuses it, and opens an agent’s chat ready to type', async () => {
        const { bridge } = await mac();
        const wrapper = mountIn(DesktopAgentsPage);
        await wrapper.vm.$router.isReady();
        await see(() => expect(wrapper.findAll('[data-link-device]')).toHaveLength(1));
        expect(document.activeElement).toBe(document.body);
        linkAsked.value = true;
        await see(() => expect(wrapper.find('[data-cancel-link]').exists()).toBe(true));
        await see(() => expect(bridge.opened).toHaveLength(1));
        expect(linkAsked.value).toBe(false);
        linkAsked.value = true;
        await flushPromises();
        expect(linkAsked.value).toBe(false);
        expect(bridge.opened).toHaveLength(1);
        openAgentThread.mockClear();
        await row(wrapper, 'Codex').get('[data-open-chat]').trigger('click');
        await see(() => expect(openAgentThread).toHaveBeenCalledWith(expect.any(String), true));
        expect(wrapper.vm.$route.path).toBe('/');
    });

    it('says what is wrong with an address, one sentence each', async () => {
        const { bridge, wrapper } = await open('#or3-mac=server', bridge => {
            bridge.servers.set('https://plain.example', { old: false, problem: 'insecure' });
            bridge.servers.set('https://shop.example', { old: false, problem: 'not_or3' });
            bridge.servers.set('https://old.example', { old: false, problem: 'moved', movedTo: 'https://new.example' });
            bridge.servers.set('https://new.example', { name: 'New', old: false });
        });
        const attempt = async (address: string, says: string) => {
            await wrapper.get('input').setValue(address);
            await wrapper.get('form').trigger('submit');
            await see(() => expect(wrapper.get('[role=alert]').text()).toBe(says));
        };
        await see(() => expect(wrapper.find('input').exists()).toBe(true));
        await attempt('???', 'That isn’t an address. Try something like chat.example.com.');
        await attempt('nobody.example', 'Can’t reach nobody.example. Check the address and try again.');
        await attempt('plain.example', 'plain.example has no secure connection, so OR3 won’t use it.');
        await attempt('shop.example', 'OR3 isn’t running at shop.example.');
        await attempt('old.example', 'old.example now sends people to new.example.');
        expect(bridge.asked.some(item => item.action === 'signIn')).toBe(false);
        await wrapper.get('[data-use-moved]').trigger('click');
        await see(async () => expect((await bridge.settings()).siteOrigin).toBe('https://new.example'));
        await see(() => expect(title(wrapper)).toBe('Agents'));
    });

    it('can be stopped while the browser is open', async () => {
        let finish!: () => void;
        const { bridge, wrapper } = await open('', bridge => {
            const real = bridge.server;
            bridge.server = async request => {
                if (request?.action === 'signIn') await new Promise<void>(resolve => (finish = resolve));
                return real(request);
            };
        });
        await see(() => expect(wrapper.find('[data-sign-in]').exists()).toBe(true));
        await wrapper.get('[data-sign-in]').trigger('click');
        await see(() => expect(wrapper.get('[role=status]').text()).toBe('Continue in your browser to sign in.'));
        // One button in the same place, so the keyboard stays there.
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-cancel-sign-in]').element));
        await wrapper.get('[data-cancel-sign-in]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-sign-in]').element));
        expect(bridge.asked.at(-1)).toEqual({ action: 'cancelServer' });
        finish();
    });

    it('ignores a late server check after choosing local agents', async () => {
        let finish!: () => void;
        const { bridge, wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (request?.action !== 'check') return real(request);
                await new Promise<void>(resolve => { finish = resolve; });
                return { origin: 'https://or3.example', inUse: true, old: false };
            };
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-try-server]').trigger('click');
        await wrapper.get('[data-open-agents]').trigger('click');
        await see(() => expect(title(wrapper)).toBe('Agents on this Mac'));
        finish();
        await flushPromises();
        expect(bridge.asked.some(item => item.action === 'open')).toBe(false);
    });

    it('keeps retry disabled while the native open is pending and reports a failed check', async () => {
        let finish!: () => void;
        const { wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            let first = true;
            bridge.server = async request => {
                if (request?.action === 'check' && first) {
                    first = false;
                    throw new Error('offline');
                }
                if (request?.action === 'open') {
                    await new Promise<void>(resolve => { finish = resolve; });
                    throw new Error('offline');
                }
                return real(request);
            };
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-try-server]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toBe('It still doesn’t answer.');
        await wrapper.get('[data-try-server]').trigger('click');
        await see(() => expect(finish).toBeDefined());
        expect(wrapper.get('[data-try-server]').attributes('disabled')).toBeDefined();
        finish();
        await see(() => expect(wrapper.get('[data-try-server]').attributes('disabled')).toBeUndefined());
    });

    it('keeps retry available if opening the server fails after a successful check', async () => {
        const { wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (request?.action === 'open') throw new Error('offline');
                return real(request);
            };
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-try-server]').trigger('click');
        await flushPromises();
        expect(wrapper.find('[data-try-server]').exists()).toBe(true);
        expect(wrapper.get('[role=alert]').text()).toBe('It still doesn’t answer.');
    });

    it('offers the agents when the server can’t be reached, and never an empty workspace', async () => {
        const { bridge, wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            bridge.servers.set('https://or3.example', { old: false, problem: 'unreachable' });
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-try-server]').trigger('click');
        await see(() => expect(wrapper.get('[role=alert]').text()).toBe('It still doesn’t answer.'));
        await wrapper.get('[data-open-agents]').trigger('click');
        await see(() => expect(title(wrapper)).toBe('Agents on this Mac'));
        expect(bridge.asked.some(item => item.action === 'open')).toBe(false);
    });

    it.each([
        ['the same server is still failing', {}, true],
        ['the server answers again', { problem: undefined }, false],
        ['another server is in use', { origin: 'https://other.example' }, false],
        ['the app does not answer', undefined, false],
    ] as const)('opens a chat here after choosing to do without, only while %s', async (_, change, local) => {
        openAgentThread.mockClear();
        let chosen = false;
        const { wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (chosen && request?.action === 'open') throw new Error('unavailable');
                if (chosen && !change) throw new Error('no answer');
                const answer = await real(request);
                return { ...answer, workspaceAgents: false, ...(chosen && change) };
            };
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-open-agents]').trigger('click');
        await see(() => expect(row(wrapper, 'Codex')?.get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        expect(wrapper.text()).not.toContain('Workspace agent chats are turned off');
        chosen = true;
        await row(wrapper, 'Codex').get('[data-open-chat]').trigger('click');
        if (local) await see(() => expect(openAgentThread).toHaveBeenCalledTimes(1));
        else {
            await see(() => expect(wrapper.find('[data-retry-chat]').exists()).toBe(true));
            expect(openAgentThread).not.toHaveBeenCalled();
        }
    });

    it('opens the local chat directly when offline even if workspaceAgents is enabled and open() would clear problem', async () => {
        openAgentThread.mockClear();
        const openCalls: unknown[] = [];
        const { wrapper } = await open('#or3-mac=offline', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (request?.action === 'open') {
                    openCalls.push(request);
                    bridge.setProblem(undefined);
                    return { ...(await real({ action: 'status' })), workspaceAgents: true };
                }
                return { ...(await real(request)), workspaceAgents: true };
            };
        });
        await see(() => expect(title(wrapper)).toBe('Can’t reach or3.example'));
        await wrapper.get('[data-open-agents]').trigger('click');
        await see(() => expect(row(wrapper, 'Codex')?.get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        await row(wrapper, 'Codex').get('[data-open-chat]').trigger('click');
        await see(() => expect(openAgentThread).toHaveBeenCalledTimes(1));
        expect(openCalls).toHaveLength(0);
    });

    it('keeps offline agents full-window and local when opened directly via #or3-mac=agents while unreachable', async () => {
        openAgentThread.mockClear();
        const openCalls: unknown[] = [];
        const { wrapper } = await open('#or3-mac=agents', async bridge => {
            await bridge.server({ action: 'signIn' });
            bridge.setProblem('unreachable');
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (request?.action === 'open') openCalls.push(request);
                return real(request);
            };
        });
        await see(() => expect(title(wrapper)).toBe('Agents on this Mac'));
        expect(wrapper.find('.desktop-screen--panel').exists()).toBe(false);
        await row(wrapper, 'Codex').get('[data-open-chat]').trigger('click');
        await see(() => expect(openAgentThread).toHaveBeenCalledTimes(1));
        expect(openCalls).toHaveLength(0);
    });

    it('says when a server is too old for agents', async () => {
        const { wrapper } = await open('#or3-mac=agents', async bridge => {
            bridge.servers.set('https://or3.example', { name: 'OR3', old: true });
            await bridge.server({ action: 'signIn' });
        });
        await see(() => expect(wrapper.text()).toContain('Update your OR3 server to use agents at or3.example.'));
    });
});

describe('opening a chat while signed in', () => {
    /** `answer` stands in for the app being asked to open a chat in the workspace. */
    async function panel(answer: () => Promise<boolean>, statusKnown = true, workspaceAgents?: boolean) {
        openAgentThread.mockClear();
        const tries: string[] = [];
        await mac({}, async bridge => {
            await bridge.server({ action: 'signIn' });
            const real = bridge.server.bind(bridge);
            bridge.server = async request => {
                if (!statusKnown && request?.action === 'status') throw new Error('no answer');
                if (request?.action !== 'open' || !request.threadId) return { ...await real(request), workspaceAgents };
                tries.push(request.threadId);
                if (!await answer()) throw new Error('unavailable');
                return real({ action: 'status' });
            };
        });
        const wrapper = mountIn(DesktopAgentsPage, '#or3-mac=agents&server');
        await wrapper.vm.$router.isReady();
        await see(() => expect(row(wrapper, 'Codex')?.get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        const open = () => row(wrapper, 'Codex').get('[data-open-chat]').trigger('click');
        return { wrapper, tries, open };
    }

    it('warns before offering a device link inside the workspace', async () => {
        const { wrapper } = await panel(async () => true, true, true);
        await see(() => expect(wrapper.get('[data-link-device]').text()).toContain('Only link devices on an OR3 site you trust.'));
        await wrapper.get('[data-link-device]').trigger('click');
        await see(() => expect(wrapper.find('[data-cancel-link]').exists()).toBe(true));
    });

    it('explains disabled workspace chats before opening and waits for an explicit local choice', async () => {
        const { wrapper, tries, open } = await panel(async () => false, true, false);
        expect(wrapper.text()).toContain('Workspace agent chats are turned off');
        expect(wrapper.find('[data-local-chat]').exists()).toBe(false);
        await open();
        await see(() => expect(wrapper.find('[data-local-chat]').exists()).toBe(true));
        expect(tries).toEqual([]);
        expect(wrapper.find('[data-retry-chat]').exists()).toBe(false);
        expect(wrapper.vm.$route.path).toBe(SCREEN_PATH);
        expect(openAgentThread).not.toHaveBeenCalled();
        const threadId = unopenedThread.value;
        await wrapper.get('[data-local-chat]').trigger('click');
        await see(() => expect(openAgentThread).toHaveBeenCalledWith(threadId, true));
        expect(wrapper.vm.$route.path).toBe('/');
    });

    it('leaves it to the workspace once the app has dealt with it', async () => {
        const { wrapper, tries, open } = await panel(async () => true, true, true);
        expect(wrapper.text()).not.toContain('Workspace agent chats are turned off');
        await open();
        await see(() => expect(tries).toHaveLength(1));
        await flushPromises();
        expect(wrapper.find('[data-retry-chat]').exists()).toBe(false);
        expect(wrapper.vm.$route.path).toBe(SCREEN_PATH);
        expect(openAgentThread).not.toHaveBeenCalled();
    });

    it.each([true, false])('stays on the panel with another try, status known: %s', async statusKnown => {
        let works = false;
        const { wrapper, tries, open } = await panel(async () => works, statusKnown);
        await open();
        await see(() => expect(wrapper.find('[data-retry-chat]').exists()).toBe(true));
        expect(wrapper.vm.$route.path).toBe(SCREEN_PATH);
        works = true;
        await wrapper.get('[data-retry-chat]').trigger('click');
        await see(() => expect(wrapper.find('[data-retry-chat]').exists()).toBe(false));
        expect(tries).toHaveLength(2);
        expect(tries[0]).toBe(tries[1]);
        expect(openAgentThread).not.toHaveBeenCalled();
    });

    it('never opens a notified chat among the local ones', async () => {
        const { bridge } = await mac();
        await bridge.server({ action: 'signIn' });
        openAgentThread.mockClear();
        const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { render: () => null } }] });
        cleanups.push(registerDesktopApp(router));
        await router.push('/chat#or3-mac=thread&threadId=abc');
        expect(router.currentRoute.value.fullPath).toBe(SCREEN_PATH + '#or3-mac=agents&server');
        expect(unopenedThread.value).toBe('abc');
        expect(openAgentThread).not.toHaveBeenCalled();
    });
});

describe('looking like the workspace', () => {
    it('follows its look on the app’s own screens, and not in chats opened here', async () => {
        finishSignIn();
        const { bridge } = await mac();
        const follow = vi.fn(async () => {});
        const page = { component: { render: () => null } };
        const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', ...page }, { path: '/chat', ...page }] });
        const dispose = registerDesktopApp(router, undefined, { follow });
        const last = () => (follow.mock.calls.at(-1) as unknown[] | undefined)?.[0];
        await router.push('/');
        bridge.setLook({ mode: 'dark', theme: 'blank' });
        expect(last()).toEqual({ mode: 'dark', theme: 'blank' });
        await router.push('/#or3-mac=agents&server');
        bridge.setLook({ mode: 'light' });
        expect(last()).toEqual({ mode: 'light' });
        // The bridge is checked as well as the page behind it.
        bridge.setLook({ mode: 'light', theme: 'x;}' } as never);
        expect(last()).toBeNull();
        bridge.setLook({ mode: 'dark' });
        await router.push('/chat');
        expect(last()).toBeNull();
        await router.push(SCREEN_PATH);
        expect(last()).toEqual({ mode: 'dark' });
        dispose();
        follow.mockClear();
        bridge.setLook({ mode: 'light' });
        expect(follow).not.toHaveBeenCalled();
    });
});

describe('where the Mac app opens', () => {
    const app = async (afterHydration?: (run: () => void) => void) => {
        await mac();
        const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }, { path: '/chat', component: { render: () => null } }] });
        cleanups.push(registerDesktopApp(router, afterHydration));
        return router;
    };

    it('opens on signing in until that is answered, and on the chats from then on', async () => {
        const first = await app();
        await first.push('/');
        expect(first.currentRoute.value.path).toBe(SCREEN_PATH);
        await first.push('/');
        expect(first.currentRoute.value.path).toBe('/');
        finishSignIn();
        const later = await app();
        await later.push('/');
        expect(later.currentRoute.value.path).toBe('/');
    });

    it('opens what the menu bar asks for over the chats, or beside a server’s own pages', async () => {
        finishSignIn();
        const router = await app();
        await router.push('/chat#or3-mac=settings');
        expect(router.currentRoute.value.fullPath).toBe('/chat?dashboard=core:mac-app&page=settings');
        await router.push('/chat#or3-mac=agents');
        expect(router.currentRoute.value.fullPath).toBe('/chat?dashboard=core:agents&page=agents');
        expect(linkAsked.value).toBe(false);
        await router.push('/chat#or3-mac=agents&quick');
        expect(quickChatAsked.value).toBe(true);
        await router.push('/chat#or3-mac=link');
        expect(quickChatAsked.value).toBe(false);
        expect(router.currentRoute.value.fullPath).toBe('/chat?dashboard=core:agents&page=agents');
        expect(linkAsked.value).toBe(true);
        await router.push('/chat#or3-mac=link&server');
        expect(router.currentRoute.value.fullPath).toBe(SCREEN_PATH + '#or3-mac=link&server');
        await router.push('/chat#or3-mac=offline&server');
        expect(router.currentRoute.value.path).toBe(SCREEN_PATH);
        await router.push('/chat#or3-mac=server&server');
        expect(router.currentRoute.value.fullPath).toBe(SCREEN_PATH + '#or3-mac=server&server');
    });

    it('offers linking only when there is a relay, or a device to take back', async () => {
        const link = { relay: false, devices: [] as unknown[] };
        const { host } = await mac({}, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/link') return { status: 200, body: { link: { phase: 'off' }, available: link.relay } };
                if (message.path === '/api/devices') return { status: 200, body: { devices: link.devices } };
                return request(message, signal);
            };
        });
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(row(wrapper, 'Codex')).toBeTruthy());
        expect(wrapper.text()).not.toContain('Your devices');
        link.devices = [{ deviceId: 'd', name: 'Old tablet', agentIds: [] }];
        host.agents.changed('devices');
        await see(() => expect(wrapper.text()).toContain('Old tablet'));
        expect(wrapper.find('[data-link-device]').exists()).toBe(false);
        link.devices = [];
        link.relay = true;
        host.agents.changed('link');
        await see(() => expect(wrapper.find('[data-link-device]').exists()).toBe(true));
    });

    it('restores keyboard focus after unblocking, removing, or stopping all linked devices', async () => {
        const devices = [
            { deviceId: 'dev-1', name: 'Phone', agentIds: [], connected: false, blocked: true, approvals: false, lockReading: false },
            { deviceId: 'dev-2', name: 'Tablet', agentIds: [], connected: false, blocked: false, approvals: false, lockReading: false },
        ];
        const { host } = await mac({}, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/link') return { status: 200, body: { link: { phase: 'off' }, available: true } };
                if (message.path === '/api/devices' && message.method === 'GET') return { status: 200, body: { devices: [...devices] } };
                if (message.path === '/api/devices/dev-1/allow-again' && message.method === 'POST') {
                    devices[0] = { ...devices[0]!, blocked: false };
                    host.agents.changed('devices');
                    return { status: 200, body: { ok: true } };
                }
                if (message.path === '/api/devices/dev-1' && message.method === 'DELETE') {
                    devices.splice(0, 1);
                    host.agents.changed('devices');
                    return { status: 200, body: { ok: true } };
                }
                if (message.path === '/api/remote/stop-all' && message.method === 'POST') {
                    devices.length = 0;
                    host.agents.changed('devices');
                    return { status: 200, body: { ok: true } };
                }
                return request(message, signal);
            };
        });
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(wrapper.find('[data-allow-again]').exists()).toBe(true));
        await wrapper.get('[data-allow-again]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-access="dev-1"]').element));

        await wrapper.get('[data-access="dev-1"]').trigger('click');
        await wrapper.get('[data-remove="dev-1"]').trigger('click');
        await wrapper.get('[data-confirm-remove]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-access="dev-2"]').element));

        await wrapper.get('[data-stop-all]').trigger('click');
        await wrapper.get('[data-confirm-stop]').trigger('click');
        await see(() => expect(document.activeElement).toBe(wrapper.get('[data-link-device]').element));
    });

    it('keeps the last active shared agent disabled even if device.agentIds contains a disconnected binding id', async () => {
        await mac({ connected: ['codex'] }, bridge => {
            const request = bridge.request.bind(bridge);
            bridge.request = async (message, signal) => {
                if (message.path === '/api/link') return { status: 200, body: { link: { phase: 'off' }, available: true } };
                if (message.path === '/api/devices' && message.method === 'GET') {
                    return {
                        status: 200,
                        body: {
                            devices: [{
                                deviceId: 'dev-1', name: 'Phone', agentIds: ['binding-codex', 'binding-disconnected'],
                                connected: true, blocked: false, approvals: false, lockReading: false,
                            }],
                        },
                    };
                }
                return request(message, signal);
            };
        });
        const wrapper = mountIn(DesktopAgentsPage);
        await see(() => expect(wrapper.find('[data-access="dev-1"]').exists()).toBe(true));
        await wrapper.get('[data-access="dev-1"]').trigger('click');
        const checkbox = wrapper.get('.devices__agents input[type="checkbox"]');
        expect(checkbox.attributes('disabled')).toBeDefined();
    });

    it('opens the chat of a clicked notification, again and again', async () => {
        const router = await app();
        await router.push('/');
        for (const times of [1, 2]) {
            await router.push('/chat#or3-mac=thread&threadId=a%2Fb');
            expect(router.currentRoute.value.fullPath).toBe('/');
            expect(openAgentThread).toHaveBeenCalledTimes(times);
        }
        expect(openAgentThread).toHaveBeenLastCalledWith('a/b');
        expect(threadFromHash('#or3-mac=thread&threadId=')).toBeUndefined();
    });

    it('lets a ready-made page finish loading before moving to signing in', async () => {
        let move!: () => void;
        const router = await app(run => { move = run; });
        await router.push('/');
        expect(router.currentRoute.value.path).toBe('/');
        move();
        await see(() => expect(router.currentRoute.value.path).toBe(SCREEN_PATH));
    });
});

it('knows the addresses the menu bar opens', () => {
    expect(screenFromHash('#or3-mac=link')).toBe('link');
    expect(screenFromHash('#or3-mac=settings')).toBe('settings');
    expect(screenFromHash('#or3-mac=nope')).toBeUndefined();
    expect(screenFromHash('')).toBeUndefined();
});

describe('signing in to Hermes from the app', () => {
    /**
     * The pretend computer, with a Hermes that is installed and waiting for its sign-in. It answers the
     * sign-in and install routes as the connector does when Hermes's installer is the one signing in.
     */
    async function waitingForSignIn(signIn: (signal?: AbortSignal) => Promise<'done' | 'busy'>) {
        const asked: string[] = [];
        let signedIn = false;
        let line: { agentKey: string; phase: string; sentence: string; canCancel: boolean } | undefined;
        let news = () => {};
        const show = (phase?: string, sentence = '') => {
            line = phase ? { agentKey: 'hermes', phase, sentence, canCancel: phase === 'needs_sign_in' } : undefined;
            news();
        };
        const { host } = await mac({ connected: ['codex'] }, bridge => {
            const request = bridge.request.bind(bridge);
            const card = (item: Record<string, unknown>) => item.agentKey !== 'hermes' ? item : signedIn ? { ...item, status: 'ready' } : {
                ...item, status: 'missing_prerequisite',
                recoveryAction: { kind: 'sign_in', label: 'Sign in with Hermes', instructions: '', requiresConfirmation: true },
            };
            bridge.request = async (message, signal) => {
                asked.push(`${message.method} ${message.path}`);
                if (message.path === '/api/sign-in') {
                    show('needs_sign_in', 'Continue in your browser to sign in.');
                    let result;
                    try {
                        result = await signIn(signal);
                    } catch (error) {
                        show();
                        throw error;
                    }
                    if (result === 'busy') {
                        show('failed', 'Another sign-in is open on this computer. Finish it, then try again.');
                        return { status: 500, body: { code: 'sign_in_failed' } };
                    }
                    signedIn = true;
                    show('ready', 'Ready.');
                    return { status: 200, body: { ok: true } };
                }
                if (message.path === '/api/installs' && message.method === 'GET') return { status: 200, body: { installs: line ? [line] : [] } };
                if (message.path === '/api/installs/hermes') {
                    show();
                    return { status: 200, body: { installs: [] } };
                }
                const answer = await request(message, signal);
                const body = answer.body as { catalog?: Record<string, unknown>[] };
                return body?.catalog ? { ...answer, body: { ...body, catalog: body.catalog.map(card) } } : answer;
            };
        });
        news = () => host.agents.changed('installs');
        const wrapper = mount(DesktopAgentList, { global: { stubs } });
        await see(() => expect(row(wrapper, 'Hermes').find('[data-sign-in]').exists()).toBe(true));
        return { wrapper, asked };
    }

    it('signs in without a command to type, then offers Connect', async () => {
        let finish!: (result: 'done') => void;
        const { wrapper, asked } = await waitingForSignIn(() => new Promise(resolve => { finish = resolve; }));
        await row(wrapper, 'Hermes').get('[data-sign-in]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-cancel-sign-in]').exists()).toBe(true));
        expect(row(wrapper, 'Hermes').get('[role=status]').text()).toContain('Finish signing in');
        expect(row(wrapper, 'Hermes').text()).not.toContain('hermes model');
        finish('done');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-connect]').exists()).toBe(true));
        expect(asked).toContain('POST /api/sign-in');
    });

    it('finishes a pending sign-in quietly after the panel closes', async () => {
        let finish!: (result: 'done') => void;
        const { wrapper } = await waitingForSignIn(() => new Promise(resolve => { finish = resolve; }));
        await row(wrapper, 'Hermes').get('[data-sign-in]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-cancel-sign-in]').exists()).toBe(true));
        window.dispatchEvent(new Event('or3-panel-dismissed'));
        finish('done');
        await see(() => expect(row(wrapper, 'Hermes').get('[data-open-chat]').attributes('aria-label')).toContain('Open chat with'));
        expect(wrapper.emitted('open-thread')).toBeUndefined();
    });

    it('goes back to Sign in when cancelled', async () => {
        const { wrapper } = await waitingForSignIn(signal => new Promise((_resolve, reject) =>
            signal!.addEventListener('abort', () => reject(signal!.reason as Error))));
        await row(wrapper, 'Hermes').get('[data-sign-in]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-cancel-sign-in]').exists()).toBe(true));
        await row(wrapper, 'Hermes').get('[data-cancel-sign-in]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-sign-in]').exists()).toBe(true));
        expect(row(wrapper, 'Hermes').find('[role=alert]').exists()).toBe(false);
    });

    it('says one sentence after a failed sign-in, and Try again signs in', async () => {
        let result: 'done' | 'busy' = 'busy';
        const { wrapper, asked } = await waitingForSignIn(async () => result);
        await row(wrapper, 'Hermes').get('[data-sign-in]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-retry]').exists()).toBe(true));
        await flushPromises();
        expect(row(wrapper, 'Hermes').get('[role=status]').text()).toContain('Another sign-in is open');
        expect(row(wrapper, 'Hermes').find('[role=alert]').exists()).toBe(false);
        result = 'done';
        await row(wrapper, 'Hermes').get('[data-retry]').trigger('click');
        await see(() => expect(row(wrapper, 'Hermes').find('[data-connect]').exists()).toBe(true));
        expect(asked).not.toContain('POST /api/installs');
    });
});
