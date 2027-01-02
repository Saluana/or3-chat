import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigateTo: vi.fn(), ssr: true }));
vi.mock('#app', () => ({ defineNuxtRouteMiddleware: (run: unknown) => run, navigateTo: mocks.navigateTo }));

import LinkPage from '../agents/link.vue';
import middleware from '~/middleware/agents-link-offer.global';
import { keepLinkOffer, readLinkOffer } from '~/utils/agents-link-offer';

const run = middleware as unknown as (to: { path: string; hash: string; query: object }) => unknown;
const fragment = (value: unknown) => '#offer=' + Buffer.from(JSON.stringify(value)).toString('base64url');
const offer = (changes: Record<string, unknown> = {}) => ({
    offerId: 'made-up-offer-id-00000',
    route: { provider: 'iroh', version: 1, data: 'made-up' },
    expiresAt: Date.now() + 100_000,
    ...changes,
});

const post = vi.fn();
const wrappers: VueWrapper[] = [];
async function open(press = true) {
    const wrapper = mount(LinkPage, {
        global: { stubs: { UIcon: true, UButton: { template: '<button @click="$emit(\'click\')"><slot /></button>' } } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    if (press && wrapper.text().includes('Link a device to this computer?')) {
        await wrapper.find('button').trigger('click');
        await flushPromises();
    }
    return wrapper;
}

beforeEach(() => {
    sessionStorage.clear();
    mocks.ssr = true;
    mocks.navigateTo.mockReset().mockImplementation((to: unknown) => to);
    post.mockReset().mockImplementation(async (_url, options) => ({ expiresAt: options.body.expiresAt }));
    Object.entries({
        computed, ref, onMounted, onBeforeUnmount,
        definePageMeta: () => {},
        useIcon: (name: string) => name,
        useRuntimeConfig: () => ({ public: { ssrAuthEnabled: mocks.ssr } }),
        navigateTo: mocks.navigateTo,
        $fetch: post,
    }).forEach(([name, value]) => vi.stubGlobal(name, value));
});
afterEach(() => {
    wrappers.splice(0).forEach(wrapper => wrapper.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('link offer capture', () => {
    it('takes the offer out of the address before the lock page can copy it', () => {
        for (const path of ['/agents/link', '/welcome']) {
            sessionStorage.clear();
            const result = run({ path, hash: fragment(offer()), query: { next: '/agents/link' } });
            expect(result).toEqual({ path, query: { next: '/agents/link' } });
            expect(mocks.navigateTo).toHaveBeenLastCalledWith(result, { replace: true });
            expect(readLinkOffer()).toMatchObject({ sent: false });
        }
        mocks.navigateTo.mockClear();
        sessionStorage.clear();
        run({ path: '/chat', hash: fragment(offer()), query: {} });
        run({ path: '/agents/link', hash: '#section', query: {} });
        expect(mocks.navigateTo).not.toHaveBeenCalled();
        expect(sessionStorage.length).toBe(0);
    });

    it('keeps only the three fields, and nothing from a broken or oversized fragment', () => {
        keepLinkOffer(fragment({ ...offer(), name: 'Office Mac' }));
        expect(sessionStorage.getItem('or3:agents-link-offer')).not.toContain('Office Mac');
        for (const hash of ['#offer=%%%', '#offer=', fragment('text'), fragment({ offerId: 'x' }),
            fragment({ ...offer(), route: 'x'.repeat(5000) })]) {
            keepLinkOffer(fragment(offer()));
            keepLinkOffer(hash);
            expect(readLinkOffer(), hash.slice(0, 40)).toBeNull();
        }
    });

    it('posts an offer that carries the contract\'s `endsAt` as `expiresAt`', () => {
        const { expiresAt, ...rest } = offer();
        keepLinkOffer(fragment({ ...rest, endsAt: expiresAt }));
        expect(readLinkOffer()).toEqual({ sent: false, expiresAt, offer: { ...rest, expiresAt } });
    });

    it('drops an offer once it has ended', () => {
        keepLinkOffer(fragment(offer({ expiresAt: Date.now() - 1 })));
        expect(readLinkOffer()).toBe('expired');
        expect(sessionStorage.length).toBe(0);
    });
});

describe('/agents/link', () => {
    it('sends nothing until the person presses the button', async () => {
        keepLinkOffer(fragment(offer()));
        const page = await open(false);
        expect(page.text()).toContain('only if you just chose Link your device on your own computer');
        expect(post).not.toHaveBeenCalled();
        await page.find('button').trigger('click');
        await flushPromises();
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('posts the offer once and says the computer is ready, also after a reload', async () => {
        const made = offer();
        keepLinkOffer(fragment(made));
        const page = await open();
        expect(post).toHaveBeenCalledWith('/api/agents/link-offers', expect.objectContaining({
            method: 'POST', headers: { 'x-or3-agents-intent': 'link' }, body: made,
        }));
        expect(page.find('[role="status"]').text()).toBe('This computer is ready to link. Open OR3 on your other device.');
        // Where to go, as they would type it.
        expect(page.find('[data-address]').text()).toBe(location.origin);
        expect(sessionStorage.getItem('or3:agents-link-offer')).not.toContain('made-up');
        expect((await open()).text()).toContain('ready to link');
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('shows a public phone destination only once the Mac has announced the offer', async () => {
        vi.stubGlobal('location', { origin: 'https://or3.example' });
        keepLinkOffer(fragment(offer()));
        const page = await open(false);
        expect(page.find('img[alt^="QR code"]').exists()).toBe(false);
        await page.find('button').trigger('click');
        await flushPromises();
        expect(page.get('img[alt^="QR code"]').attributes('alt')).toContain('or3.example/agents/pair');
        expect(page.get('[data-address]').text()).toBe('or3.example/agents/pair');
    });

    it('says when the offer took too long, whether the browser or the server notices', async () => {
        keepLinkOffer(fragment(offer({ expiresAt: Date.now() - 1 })));
        expect((await open()).text()).toContain('link expired');
        expect(post).not.toHaveBeenCalled();
        keepLinkOffer(fragment(offer()));
        post.mockRejectedValueOnce({ statusCode: 410 });
        expect((await open()).text()).toContain('link expired');
    });

    it('lets the Mac report the result after an offer that was already posted ends', async () => {
        vi.useFakeTimers();
        keepLinkOffer(fragment(offer()));
        const page = await open();
        await vi.advanceTimersByTimeAsync(101_000);
        expect(page.text()).toContain('Check Your devices');
        expect((await open()).text()).toContain('Check Your devices');
    });

    it('offers one way on when posting fails', async () => {
        keepLinkOffer(fragment(offer()));
        post.mockRejectedValueOnce({ statusCode: 500 });
        const page = await open();
        expect(page.text()).toContain('could not be offered');
        expect(page.findAll('button')).toHaveLength(1);
        await page.find('button').trigger('click');
        await flushPromises();
        expect(page.text()).toContain('ready to link');

        for (const [statusCode, words] of [[401, 'Sign in'], [403, 'turned off'], [429, 'too many tries']] as const) {
            keepLinkOffer(fragment(offer()));
            post.mockRejectedValueOnce({ statusCode });
            const failed = await open();
            expect(failed.text()).toContain(words);
            expect(failed.text()).not.toMatch(/\d{3}/);
        }
    });

    it('explains what to do with no offer, and posts nothing on a static build', async () => {
        expect((await open()).text()).toContain('choose Link your device');
        mocks.ssr = false;
        keepLinkOffer(fragment(offer()));
        expect((await open()).text()).toContain('could not be offered');
        expect(post).not.toHaveBeenCalled();
    });
});
