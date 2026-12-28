/** Where the keyboard goes as a linked device's screens change, against the pretend computer. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { linkErrorText } from '../../../../../packages/agent-link/src/contract';
import { PretendConnector } from '../../../../../packages/agent-link/test-kit';
import { setLinkedSupport, useLinkedConnection } from '~/composables/agents/linkedTransport';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import LinkedLinking from '../LinkedLinking.vue';
import LinkedSetup from '../LinkedSetup.vue';
import LinkedSidebar from '../LinkedSidebar.vue';
import LinkedUnlink from '../LinkedUnlink.vue';

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
/** Whether the test browser has passkeys. */
const passkeys = vi.hoisted(() => ({ here: false }));
vi.mock('../../../../../packages/agent-link/src/secure/passkey', async original => ({
    ...await original<object>(), canUsePasskey: async () => passkeys.here,
}));

enableAutoUnmount(afterEach);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    passkeys.here = false;
    vi.unstubAllGlobals();
    setAgentSession(null);
    setLinkedSupport(undefined);
    localStorage.clear();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PIN = '493817';
const see = (check: () => unknown) => vi.waitFor(check, { timeout: 4000, interval: 10 });
const focused = () => document.activeElement;

async function setUp(step: 'offered' | 'linked' | 'unlocked', dialog: () => Promise<boolean> = async () => true) {
    const host = await new PretendConnector({ pace: 1, dialog }).start();
    cleanups.push(() => host.stop());
    setLinkedSupport({ access: host.device(), offers: async () => host.offers(), passkey: async () => ({}) });
    const connection = useLinkedConnection()!;
    const session = createAgentSession({ transport: connection.transport, retryDelays: [5, 10] });
    setAgentSession(session);
    cleanups.push(() => session.disconnect());
    const device = useLinkedDevice()!;
    await host.startLink();
    await device.lookForOffer();
    if (step === 'offered') return { host, connection, session, device };
    device.startLinking();
    await see(() => expect(session.state.status).toBe('ready'));
    if (step === 'unlocked') {
        expect(await device.setUp(PIN)).toEqual({ ok: true });
        await see(() => expect(device.lock?.state).toBe('unlocked'));
    }
    return { host, connection, session, device };
}

describe('linking this device', () => {
    it('keeps the keyboard on Cancel, and reads the code one digit at a time', async () => {
        let allow: ((value: boolean) => void) | undefined;
        await setUp('offered', () => new Promise(resolve => { allow = resolve; }));
        const wrapper = mount(LinkedLinking, { attachTo: document.body });
        const link = wrapper.get<HTMLButtonElement>('[data-link]');
        link.element.focus();
        await link.trigger('click');
        await see(() => expect(wrapper.find('.linked-linking__code').exists()).toBe(true));
        expect(focused()?.textContent?.trim()).toBe('Cancel');
        const code = wrapper.get('.linked-linking__code');
        expect(code.attributes('aria-hidden')).toBe('true');
        expect(wrapper.get('.sr-only').text()).toBe('Matching code ' + code.text().replace(/\D/g, '').split('').join(' '));
        // The computer asks on its own time, which can be after the code shows here.
        await see(() => expect(allow).toBeTypeOf('function'));
        allow!(false);
    });
});

describe('unlocking from the sidebar', () => {
    async function locked() {
        const made = await setUp('unlocked');
        made.connection.state.lock = { state: 'locked', method: 'pin' };
        const wrapper = mount(LinkedSidebar, { attachTo: document.body });
        await see(() => expect(wrapper.find('[data-unlock]').exists()).toBe(true));
        return wrapper;
    }

    it('is ready for the PIN after Unlock, and Escape puts it away again', async () => {
        const wrapper = await locked();
        await wrapper.get('[data-unlock]').trigger('click');
        const input = wrapper.get('input');
        await see(() => expect(focused()).toBe(input.element));
        await input.trigger('keydown', { key: 'Escape' });
        await see(() => expect(focused()).toBe(wrapper.get('[data-unlock]').element));
        expect(wrapper.find('input').exists()).toBe(false);
    });

    it('leaves the keyboard alone when nobody pressed Unlock', async () => {
        await locked();
        expect(focused()).toBe(document.body);
    });
});

describe('choosing how to unlock', () => {
    it('opens on the PIN without passkeys', async () => {
        await setUp('linked');
        const wrapper = mount(LinkedSetup, { attachTo: document.body });
        // Before the passkey code has loaded, so nothing changes on the screen.
        expect(wrapper.get('.linked-setup__title').text()).toBe('Choose a 6-digit PIN');
    });

    it('moves the keyboard with the choice', async () => {
        passkeys.here = true;
        vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
        await setUp('linked');
        const wrapper = mount(LinkedSetup, { attachTo: document.body });
        expect(wrapper.get('.linked-setup__main').text()).toBe('Use a passkey');
        await wrapper.get('.linked-setup__other').trigger('click');
        await see(() => expect(focused()).toBe(wrapper.get('input').element));
        await wrapper.get('.linked-setup__other').trigger('click');
        await see(() => expect(focused()).toBe(wrapper.get('.linked-setup__main').element));
    });
});

describe('unlinking this browser', () => {
    it('asks first, starting on the harmless answer, and Escape goes back', async () => {
        const { device } = await setUp('unlocked');
        const wrapper = mount(LinkedUnlink, { attachTo: document.body });
        await wrapper.get('[data-unlink]').trigger('click');
        await see(() => expect(focused()).toBe(wrapper.get('[data-keep-linked]').element));
        expect(document.getElementById(wrapper.get('[role=group]').attributes('aria-labelledby')!)?.textContent).toContain('Unlink this browser from Office Mac?');
        await wrapper.get('[data-keep-linked]').trigger('keydown', { key: 'Escape' });
        await see(() => expect(focused()).toBe(wrapper.get('[data-unlink]').element));
        expect(device.saved).not.toBeNull();
    });
});

it('starts a sentence with a capital, and leaves a computer’s own name alone', () => {
    expect(linkErrorText('host_asleep')).toBe('Your computer is asleep.');
    expect(linkErrorText('other_server', 'this Mac')).toBe('This Mac uses another OR3 server now.');
    expect(linkErrorText('host_asleep', 'studio')).toBe('studio is asleep.');
    expect(linkErrorText('host_only', 'this Mac')).toBe('Do this on this Mac.');
});
