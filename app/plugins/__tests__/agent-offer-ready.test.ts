/** "A computer is ready to link": when OR3 asks, what it says, and what its button does. */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { computed, nextTick, ref } from 'vue';

const fixture = vi.hoisted(() => ({
    kind: 'linked',
    linked: false,
    siteOn: true,
    relay: true,
    inMac: false,
    shell: true,
    offered: null as null | 'expired' | { sent: true; expiresAt: number },
    session: undefined as unknown as { value: unknown },
    setUserEnabled: undefined as unknown as Mock<(on: boolean) => Promise<void>>,
    setActivePage: undefined as unknown as Mock<(id: string) => Promise<boolean>>,
    expand: undefined as unknown as Mock<() => void>,
    device: undefined as unknown as { lookForOffer: Mock<() => Promise<void>>; startLinking: Mock<() => void> },
}));
vi.mock('~/composables/agents/agentTransport', () => ({ agentClientKind: () => fixture.kind }));
vi.mock('~/composables/agents/linkedTransport', () => ({
    useLinkedConnection: () => ({ saved: async () => (fixture.linked ? { deviceId: 'made-up' } : undefined), thisMac: fixture.inMac ? {} : undefined }),
}));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => fixture.device }));
vi.mock('~/composables/agents/useAgentAccess', () => ({
    refreshAgentPolicy: async () => {},
    useAgentAccess: () => ({
        instanceEnabled: computed(() => fixture.siteOn),
        noRelay: computed(() => !fixture.relay),
        setUserEnabled: (on: boolean) => fixture.setUserEnabled(on),
    }),
}));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: fixture.session }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    setActiveSidebarPage: (id: string) => fixture.setActivePage(id),
}));
vi.mock('~/composables/sidebar/useSidebarPages', () => ({ useSidebarPages: () => ({ getSidebarPage: () => ({}) }) }));
vi.mock('~/utils/agents-link-offer', () => ({ readLinkOffer: () => fixture.offered }));
vi.mock('~/utils/sidebarLayoutApi', () => ({
    getGlobalSidebarLayoutApi: () => (fixture.shell ? { expand: fixture.expand } : undefined),
}));

interface Toast {
    id: string;
    title: string;
    duration: number;
    'onUpdate:open': (open: boolean) => void;
    actions: { label: string; onClick: () => void }[];
}
let toasts: Toast[] = [];
const offerId = (letter: string) => letter.repeat(22);
let offers: unknown[] = [];
const offer = (letter: string, life = 110_000) => ({
    offerId: offerId(letter),
    route: { provider: 'iroh', version: 1, data: 'made-up' },
    expiresAt: Date.now() + life,
});
const fetch = vi.fn(async () => ({ offers }));
const path = ref('/chat');
const push = vi.fn(async (to: string) => { path.value = to; fixture.shell = true; });
let dispose = () => {};
let visibility: DocumentVisibilityState = 'visible';

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
function look(state: DocumentVisibilityState) {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
}
async function open() {
    let mounted = () => {};
    const { default: plugin } = await import('../agent-offer-ready.client');
    (plugin as unknown as (app: unknown) => void)({
        hook: (_name: string, run: () => void) => { mounted = run; },
        vueApp: { onUnmount: (run: () => void) => { dispose = run; } },
    });
    mounted();
    await tick();
}

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    toasts = [];
    offers = [offer('a')];
    fetch.mockClear();
    push.mockClear();
    path.value = '/chat';
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    Object.assign(fixture, {
        kind: 'linked', linked: false, siteOn: true, relay: true, inMac: false, shell: true, offered: null,
        session: ref({ session: { authenticated: true, user: { id: 'made-up-person' } } }),
        setUserEnabled: vi.fn(async () => {}),
        setActivePage: vi.fn(async () => true),
        expand: vi.fn(),
        device: { lookForOffer: vi.fn(async () => {}), startLinking: vi.fn() },
    });
    Object.entries({
        defineNuxtPlugin: (plugin: unknown) => plugin,
        useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }),
        useRouter: () => ({ currentRoute: computed(() => ({ path: path.value })), push }),
        useToast: () => ({
            add: (toast: Toast) => { toasts.push(toast); },
            remove: (id: string) => { toasts = toasts.filter(toast => toast.id !== id); },
        }),
        $fetch: fetch,
    }).forEach(([name, value]) => vi.stubGlobal(name, value));
});
afterEach(() => {
    dispose();
    dispose = () => {};
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('says once that a computer is ready, and stays until it is answered', async () => {
    await open();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ title: 'A computer is ready to link', duration: 0 });
    expect(toasts[0]!.actions.map(action => action.label)).toEqual(['Link your device']);
    await tick(40_000);
    expect(toasts).toHaveLength(1);
});

it('waits until the person leaves the editor, including when focus moves between fields', async () => {
    const draft = document.createElement('div');
    draft.setAttribute('contenteditable', 'true');
    draft.tabIndex = 0;
    const input = document.createElement('textarea');
    document.body.append(draft, input);
    try {
        draft.focus();
        await open();
        expect(toasts).toHaveLength(0);
        expect(document.activeElement).toBe(draft);
        input.focus();
        await tick(500);
        expect(toasts).toHaveLength(0);
        input.blur();
        await tick(500);
        expect(toasts).toHaveLength(1);
    } finally {
        draft.remove();
        input.remove();
    }
});

it('drops an offer that expires during editing', async () => {
    const input = document.createElement('input');
    document.body.append(input);
    try {
        input.focus();
        offers = [offer('a', 1_000)];
        await open();
        await tick(1_100);
        input.blur();
        await tick(500);
        expect(toasts).toHaveLength(0);
    } finally {
        input.remove();
    }
});

it('turns Agents on here, opens the Agents page and starts linking', async () => {
    await open();
    toasts[0]!.actions[0]!.onClick();
    await tick(100);
    expect(fixture.setUserEnabled).toHaveBeenCalledWith(true);
    expect(fixture.setActivePage).toHaveBeenCalledWith('sidebar-agents');
    expect(fixture.expand).toHaveBeenCalled();
    expect(fixture.device.startLinking).toHaveBeenCalledAfter(fixture.device.lookForOffer);
    expect(push).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
});

it('goes to the chat page first when there is no sidebar on this one', async () => {
    fixture.shell = false;
    await open();
    toasts[0]!.actions[0]!.onClick();
    await tick(100);
    expect(push).toHaveBeenCalledWith('/chat');
    expect(fixture.setActivePage).toHaveBeenCalledWith('sidebar-agents');
});

it('leaves everything off when closed, and does not say that offer again', async () => {
    await open();
    toasts[0]!['onUpdate:open'](false);
    expect(toasts).toHaveLength(0);
    expect(fixture.setUserEnabled).not.toHaveBeenCalled();
    await tick(30_000);
    look('hidden');
    look('visible');
    await tick(30_000);
    expect(toasts).toHaveLength(0);
    dispose();
    await open();
    expect(toasts).toHaveLength(0);
    // The next offer is news.
    offers = [offer('a'), offer('b', 115_000)];
    await tick(20_000);
    expect(toasts).toHaveLength(1);
});

it('takes the message away when the offer has gone', async () => {
    await open();
    offers = [];
    await tick(20_000);
    expect(toasts).toHaveLength(0);
});

it('takes the message away when the offer ends, even after it stops looking', async () => {
    offers = [offer('a', 30_000)];
    await open();
    look('hidden');
    await tick(31_000);
    expect(toasts).toHaveLength(0);
});

it('looks again soon, then less often, for two minutes, and never while hidden', async () => {
    offers = [];
    await open();
    expect(fetch).toHaveBeenCalledTimes(1);
    await tick(2_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await tick(12_001);
    expect(fetch).toHaveBeenCalledTimes(6);
    await tick(105_000);
    const checks = fetch.mock.calls.length;
    expect(checks).toBeGreaterThan(6);
    expect(checks).toBeLessThan(20);
    await tick(10 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(checks);
    look('hidden');
    look('visible');
    await tick();
    expect(fetch).toHaveBeenCalledTimes(checks + 1);
    look('hidden');
    await tick(10 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(checks + 1);
});

it('stays far inside the limit however often the tab is switched to', async () => {
    offers = [];
    await open();
    for (let second = 0; second < 60; second++) {
        look('hidden');
        look('visible');
        window.dispatchEvent(new Event('focus'));
        await tick(1_000);
    }
    // Every tab shares this gap, so this is the most one browser can ask in a minute.
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(21);
});

it('waits its turn when another tab has just asked', async () => {
    localStorage.setItem('or3:agents:link-offer-checked', String(Date.now() - 1_000));
    await open();
    expect(fetch).not.toHaveBeenCalled();
    await tick(4_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(1);
});

it('takes the message away in this tab when another tab closed it', async () => {
    await open();
    localStorage.setItem('or3:agents:link-offers-seen', JSON.stringify([offerId('a')]));
    window.dispatchEvent(new Event('storage'));
    expect(toasts).toHaveLength(0);
});

describe('asks nothing', () => {
    it.each([
        ['in the Mac app', () => { fixture.kind = 'desktop'; }],
        ['on the computer running the agents', () => { fixture.kind = 'local'; }],
        ['where this browser cannot link', () => { fixture.kind = 'none'; }],
        ['signed out', () => { fixture.session.value = { session: { authenticated: false } }; }],
        ['with Agents off for the site', () => { fixture.siteOn = false; }],
        ['on a site without a relay', () => { fixture.relay = false; }],
        ['in the Mac app’s own OR3 window', () => { fixture.inMac = true; }],
        ['once linked', () => { fixture.linked = true; }],
        ['on the linking page', () => { path.value = '/agents/link'; }],
        ['in the tab that just offered the computer', () => { fixture.offered = { sent: true, expiresAt: Date.now() + 100_000 }; }],
    ])('%s', async (_where, arrange) => {
        arrange();
        await open();
        await tick(60_000);
        expect(fetch).not.toHaveBeenCalled();
        expect(toasts).toHaveLength(0);
    });

    it('on a static build', async () => {
        vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: false } }));
        await open();
        expect(fetch).not.toHaveBeenCalled();
    });
});

it('asks once someone signs in, and takes the message away when they leave', async () => {
    fixture.session.value = null;
    await open();
    expect(fetch).not.toHaveBeenCalled();
    fixture.session.value = { session: { authenticated: true, user: { id: 'made-up-person' } } };
    await nextTick();
    await tick();
    expect(toasts).toHaveLength(1);
    fixture.session.value = { session: { authenticated: false } };
    await nextTick();
    expect(toasts).toHaveLength(0);
});
