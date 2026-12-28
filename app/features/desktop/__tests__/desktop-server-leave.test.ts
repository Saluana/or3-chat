/** Leaving a server check or a sign-in, with each answer held back until the person has gone elsewhere. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import type { Component } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { DESKTOP_BRIDGE_KEY, type ServerRequest, type ServerStatus } from '../../../../packages/agent-link/src/contract';
import { pretendDesktop, PretendConnector } from '../../../../packages/agent-link/test-kit';
import { createDesktopTransport } from '~/composables/agents/desktopTransport';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import DesktopScreen from '../DesktopScreen.vue';
import DesktopSettings from '../DesktopSettings.vue';
import { linkAsked, SCREEN_PATH } from '../shell';

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
vi.mock('~/composables/agents/useAgentAccess', async () => {
    const { ref } = await import('vue');
    return { useAgentAccess: () => ({ userEnabled: ref(true), setUserEnabled: vi.fn() }) };
});

enableAutoUnmount(afterEach);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    setAgentSession(null);
    vi.unstubAllGlobals();
    localStorage.clear();
    linkAsked.value = false;
    Reflect.deleteProperty(window, DESKTOP_BRIDGE_KEY);
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const stubs = {
    USwitch: { props: ['modelValue'], template: '<button type="button" role="switch" />' },
    UInput: {
        props: ['modelValue'], emits: ['update:modelValue'],
        template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    },
};
const A = 'https://or3.example';
const B = 'https://b.example';
const C = 'https://c.example';
const see = (check: () => unknown) => vi.waitFor(check, { timeout: 4000, interval: 10 });

/**
 * The Mac app with A in use (or no server), and B and C ready to answer. Like the real one, `cancelServer` and `forget`
 * end a sign-in that is still in the browser, and one that isn't ended changes the server.
 */
async function mac({ signedIn = true, problem, component = DesktopScreen, hash = '' }: {
    signedIn?: boolean; problem?: ServerStatus['problem']; component?: Component; hash?: string;
} = {}) {
    const host = await new PretendConnector({ pace: 1, dialog: async () => true }).start();
    cleanups.push(() => host.stop());
    const bridge = pretendDesktop(host);
    bridge.servers.set(B, { name: 'B', old: false });
    bridge.servers.set(C, { name: 'C', old: false });
    const real = bridge.server.bind(bridge);
    if (signedIn) await real({ action: 'signIn' });
    if (problem) bridge.setProblem(problem);

    const asked: string[] = [];
    const held: { request: ServerRequest; ended: boolean; release: () => void }[] = [];
    bridge.server = async (request = { action: 'status' }) => {
        const { action } = request;
        if (action === 'status') return real(request);
        const address = 'address' in request ? request.address : undefined;
        asked.push(address ? `${action} ${address}` : action);
        if (action === 'cancelServer' || action === 'forget') {
            for (const item of held) if (item.request.action === 'signIn') item.ended = true;
        }
        if (action === 'check' || action === 'signIn') {
            const item = { request, ended: false, release: () => {} };
            const released = new Promise<void>(resolve => { item.release = resolve; });
            held.push(item);
            await released;
            if (item.ended) return { ...await real({ action: 'status' }), problem: 'cancelled' };
        }
        return real(request);
    };
    Object.assign(window, { [DESKTOP_BRIDGE_KEY]: bridge });
    vi.stubGlobal('location', { protocol: 'tauri:', origin: 'tauri://localhost' });
    const session = createAgentSession({ transport: createDesktopTransport(bridge) });
    cleanups.push(() => session.disconnect());
    setAgentSession(session);
    await session.connect();

    const history = createMemoryHistory();
    history.replace(SCREEN_PATH + hash);
    const router = createRouter({ history, routes: [{ path: '/:any(.*)*', component }] });
    const wrapper = mount(component, { attachTo: document.body, global: { stubs, plugins: [router] } });
    const click = async (name: string) => {
        await see(() => expect(wrapper.get(`[data-${name}]`).attributes('disabled')).toBeUndefined());
        await wrapper.get(`[data-${name}]`).trigger('click');
        await flushPromises();
    };
    /** Lets one held answer through, then everything that follows from it. */
    const release = async (index: number) => {
        held[index]!.release();
        await flushPromises();
    };
    return {
        asked, held, router, wrapper, click, release,
        now: () => real({ action: 'status' }),
        title: () => wrapper.find('.desktop-screen__title').exists() ? wrapper.get('.desktop-screen__title').text() : '',
        async submit(address: string) {
            const before = held.length;
            await see(() => expect(wrapper.get('input').attributes('disabled')).toBeUndefined());
            await wrapper.get('input').setValue(address);
            await wrapper.get('form').trigger('submit');
            await see(() => expect(held).toHaveLength(before + 1));
        },
        /** Lets every answer through, including to questions that only come up now. */
        async settle() {
            for (let index = 0; index < held.length; index++) await release(index);
            await flushPromises();
        },
    };
}
type Mac = Awaited<ReturnType<typeof mac>>;
const SERVER = '#or3-mac=server';
const SIGNING_IN = 'Continue in your browser to sign in.';
/** Past the check, with B waiting in the browser. */
async function signingInToB(app: Mac) {
    await app.submit(B);
    await app.release(0);
    await see(() => expect(app.wrapper.text()).toContain(SIGNING_IN));
}

describe('leaving while a server is checked', () => {
    it.each([['once', 1, 'Settings'], ['twice', 2, 'Agents']])('stays on the server in use after Back %s', async (_name, times, title) => {
        const app = await mac({ hash: SERVER });
        await app.submit(B);
        for (let pressed = 0; pressed < times; pressed++) await app.click('back');
        await see(() => expect(app.title()).toBe(title));
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`]);
        expect(await app.now()).toMatchObject({ origin: A, inUse: true });
        expect(app.title()).toBe(title);
    });

    it('leaves the server removed after Back and Remove', async () => {
        const app = await mac({ hash: SERVER });
        await app.submit(B);
        await app.click('back');
        await app.click('forget-server');
        await see(() => expect(app.wrapper.find('[data-without-account]').exists()).toBe(true));
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, 'forget']);
        expect((await app.now()).inUse).toBe(false);
    });

    it('gives the first screen its buttons back at once after Back', async () => {
        const app = await mac({ signedIn: false, hash: SERVER });
        await app.submit(B);
        await app.click('back');
        await see(() => expect(app.wrapper.find('[data-sign-in]').exists()).toBe(true));
        for (const name of ['sign-in', 'without-account', 'own-server']) {
            expect(app.wrapper.get(`[data-${name}]`).attributes('disabled'), name).toBeUndefined();
        }
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`]);
        expect((await app.now()).inUse).toBe(false);
    });

    it.each([['agents', 'Agents'], ['settings', 'Settings']])('stays on the server in use when the menu bar opens %s', async (screen, title) => {
        const app = await mac({ hash: SERVER });
        await app.submit(B);
        await app.router.push(`${SCREEN_PATH}#or3-mac=${screen}&server`);
        await see(() => expect(app.title()).toBe(title));
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`]);
        expect(await app.now()).toMatchObject({ origin: A, inUse: true });
    });

    it('drops the check Settings started once Settings is left for the agents', async () => {
        const app = await mac({ signedIn: false, hash: '#or3-mac=settings&server' });
        await app.click('sign-in');
        await see(() => expect(app.asked).toEqual(['check']));
        await app.click('back');
        await see(() => expect(app.title()).toBe('Agents on this Mac'));
        await app.settle();
        expect(app.asked).toEqual(['check']);
        expect((await app.now()).inUse).toBe(false);
    });

    it('drops the check Settings started when its page closes', async () => {
        const app = await mac({ signedIn: false, component: DesktopSettings });
        await app.click('sign-in');
        await see(() => expect(app.asked).toEqual(['check']));
        app.wrapper.unmount();
        await app.settle();
        expect(app.asked).toEqual(['check']);
        expect((await app.now()).inUse).toBe(false);
    });

    it.each([['another server', C], ['the same server', B]])('switches to %s while the dropped check is still out', async (_name, next) => {
        const app = await mac({ hash: SERVER });
        await app.submit(B);
        await app.click('back');
        await app.click('switch-server');
        await app.submit(next);
        // The first answer comes late, and must neither go on nor end the second try.
        await app.release(0);
        expect(app.asked).toEqual([`check ${B}`, `check ${next}`]);
        expect(app.wrapper.get('input').attributes('disabled')).toBeDefined();
        await app.release(1);
        await see(() => expect(app.wrapper.text()).toContain(SIGNING_IN));
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, `check ${next}`, `signIn ${next}`]);
        expect(await app.now()).toMatchObject({ origin: next, inUse: true });
        await see(() => expect(app.title()).toBe('Agents'));
    });
});

describe('leaving while the browser is signing in', () => {
    it('stops the sign-in before Close shows the workspace', async () => {
        const app = await mac({ hash: SERVER });
        await signingInToB(app);
        await app.click('workspace');
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, `signIn ${B}`, 'cancelServer', 'open']);
        expect(await app.now()).toMatchObject({ origin: A, inUse: true });
    });

    it('stops the sign-in on Back', async () => {
        const app = await mac({ hash: SERVER });
        await signingInToB(app);
        await app.click('back');
        await see(() => expect(app.title()).toBe('Settings'));
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, `signIn ${B}`, 'cancelServer']);
        expect(await app.now()).toMatchObject({ origin: A, inUse: true });
    });

    it('still finishes a sign-in from Settings after its page closes', async () => {
        const app = await mac({ signedIn: false, component: DesktopSettings });
        await app.click('sign-in');
        await app.release(0);
        await see(() => expect(app.wrapper.text()).toContain('Continue in your browser.'));
        app.wrapper.unmount();
        await app.settle();
        expect(app.asked).toEqual(['check', `signIn ${A}`]);
        expect((await app.now()).inUse).toBe(true);
    });
});

describe('staying put', () => {
    it.each([['switches to another server', true], ['signs in from the first screen', false]])('%s', async (_name, signedIn) => {
        const app = await mac({ signedIn, hash: SERVER });
        await signingInToB(app);
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, `signIn ${B}`]);
        expect(await app.now()).toMatchObject({ origin: B, inUse: true });
        await see(() => expect(app.title()).toBe('Agents'));
    });

    it('says when the check fails', async () => {
        const app = await mac({ hash: SERVER });
        await app.submit('https://nobody.example');
        await app.settle();
        expect(app.wrapper.get('[role=alert]').text()).toBe('Can’t reach nobody.example. Check the address and try again.');
        expect(app.asked).toEqual(['check https://nobody.example']);
    });

    it('removes a server with nothing else going on', async () => {
        const app = await mac({ hash: '#or3-mac=settings&server' });
        await app.click('forget-server');
        await see(() => expect(app.wrapper.find('[data-without-account]').exists()).toBe(true));
        expect(app.asked).toEqual(['forget']);
    });

    it('cancels a sign-in once from its own button', async () => {
        const app = await mac({ hash: SERVER });
        await signingInToB(app);
        await app.click('cancel-sign-in');
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, `signIn ${B}`, 'cancelServer']);
        expect(await app.now()).toMatchObject({ origin: A, inUse: true });
        expect(app.title()).toBe('Switch server');
    });

    // A check that has not reached sign-in can be dropped locally.
    it('closes without a cancel when no sign-in is under way', async () => {
        const app = await mac();
        await app.click('workspace');
        expect(app.asked).toEqual(['open']);
    });

    it('closes without a cancel during a check', async () => {
        const app = await mac({ hash: SERVER });
        await app.submit(B);
        await app.click('workspace');
        await app.settle();
        expect(app.asked).toEqual([`check ${B}`, 'open']);
    });

    it('opens the agents on this Mac while the server is tried again', async () => {
        const app = await mac({ problem: 'unreachable', hash: '#or3-mac=offline' });
        await app.click('try-server');
        await app.click('open-agents');
        await see(() => expect(app.title()).toBe('Agents on this Mac'));
        await app.settle();
        expect(app.asked).toEqual(['check']);
    });

    it('opens the workspace once the server answers again', async () => {
        const app = await mac({ problem: 'unreachable', hash: '#or3-mac=offline' });
        await app.click('try-server');
        await app.settle();
        expect(app.asked).toEqual(['check', 'open']);
        await see(() => expect(app.title()).toBe('Agents'));
    });
});
