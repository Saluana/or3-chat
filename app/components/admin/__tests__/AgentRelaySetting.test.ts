import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { AgentRelayView } from '~~/shared/agents/types';
import AgentRelaySetting from '../AgentRelaySetting.vue';

const check = vi.hoisted(() => ({ checkRelay: vi.fn() }));
const folder = vi.hoisted(() => ({ downloadRelayFolder: vi.fn(async () => {}) }));
vi.mock('#imports', () => ({ useRequestURL: () => new URL('https://or3.example.com/admin/features') }));
vi.mock('~/utils/admin/relay-check', () => check);
vi.mock('~/utils/admin/relay-folder', () => ({ ...folder, RELAY_COMMAND: 'docker compose up -d' }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => 'i' }));

const saved = { url: 'https://relay.example.com/', contact: 'owner@example.com', fingerprint: 'f' };
let answer: AgentRelayView;
const post = vi.fn(async ({ action }: { action: string }) => action === 'prepare'
    ? { secret: 's'.repeat(64), relay: { ...answer, draft: saved } } : { relay: { source: 'admin', draft: saved } });
const settle = async () => { for (let i = 0; i < 6; i++) { await Promise.resolve(); await nextTick(); } };
async function open(view: AgentRelayView, attachTo?: HTMLElement) {
    answer = view;
    const wrapper = mount(AgentRelaySetting, { attachTo, global: { stubs: {
        UButton: { template: '<button><slot /></button>' }, UIcon: true,
        UInput: { props: ['modelValue'], emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">' },
    } } });
    await settle();
    return wrapper;
}
beforeEach(() => {
    sessionStorage.clear();
    check.checkRelay.mockResolvedValue({ ok: true });
    vi.stubGlobal('$fetch', (_path: string, options?: { body: { action: string } }) => options ? post(options.body) : Promise.resolve(answer));
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('the relay setting', () => {
    it('is one quiet line until someone sets it up, then three steps', async () => {
        const page = await open({ source: 'none' });
        expect(page.text()).toContain('Set up a relay to use agents from other devices.');
        await page.get('[data-set-up]').trigger('click');
        const [address, contact] = page.findAll('input');
        await address!.setValue('relay.example.com');
        await contact!.setValue('owner@example.com');
        await page.get('form').trigger('submit');
        await settle();
        expect(folder.downloadRelayFolder).toHaveBeenCalledWith({
            url: saved.url, contact: saved.contact, or3: 'https://or3.example.com', secret: 's'.repeat(64),
        });
        expect(page.text()).toContain('docker compose up -d');
        // The secret is never on the page.
        expect(page.html()).not.toContain('ssss');

        check.checkRelay.mockResolvedValueOnce({ ok: false, reason: 'silent' });
        await page.get('[data-check]').trigger('click');
        await settle();
        expect(page.get('[role=alert]').text()).toContain('relay.example.com doesn’t answer securely yet.');
        check.checkRelay.mockResolvedValueOnce({ ok: true, relay: { source: 'admin', url: saved.url, active: saved } });
        await page.get('[data-check]').trigger('click');
        await settle();
        expect(page.get('[role=status]').text()).toContain('Working');
        expect(page.attributes('data-step')).toBe('closed');
    });

    it('lets an admin correct a draft without losing the email or replacing the folder on Cancel', async () => {
        const page = await open({ source: 'admin', draft: saved });
        await page.get('[data-continue]').trigger('click');
        await page.get('[data-edit-address]').trigger('click');
        expect(page.get('input').element.value).toBe('relay.example.com');
        expect(page.get<HTMLInputElement>('input[type=email]').element.value).toBe(saved.contact);
        expect(page.text()).toContain('replaces the previous setup secret');
        await page.get('input').setValue('not-yet-saved.example.com');
        await page.get('form').trigger('keydown', { key: 'Escape' });
        expect(page.attributes('data-step')).toBe('steps');
        expect(page.text()).toContain('relay.example.com');
        expect(post).not.toHaveBeenCalled();
        expect(folder.downloadRelayFolder).not.toHaveBeenCalled();
    });

    it('goes on checking by itself after the reload that a new address needs, once', async () => {
        const reload = vi.fn();
        vi.stubGlobal('location', { ...window.location, reload });
        check.checkRelay.mockResolvedValue({ ok: false, reason: 'blocked' });
        const page = await open({ source: 'admin', draft: saved });
        await page.get('[data-continue]').trigger('click');
        await page.get('[data-check]').trigger('click');
        await settle();
        expect(reload).toHaveBeenCalledOnce();
        const again = await open({ source: 'admin', draft: saved });
        expect(reload).toHaveBeenCalledOnce();
        expect(again.get('[role=alert]').text()).toContain('https://relay.example.com wss://relay.example.com');
        check.checkRelay.mockReset();
    });

    it('leaves focus on another setting when a slow check finishes', async () => {
        const other = document.createElement('button');
        document.body.append(other);
        const page = await open({ source: 'admin', draft: saved }, document.body);
        try {
            await page.get('[data-continue]').trigger('click');
            await settle();
            expect(document.activeElement).toBe(page.get('ol').element);
            const result = Promise.withResolvers<unknown>();
            check.checkRelay.mockReturnValueOnce(result.promise);
            await page.get('[data-check]').trigger('click');
            other.focus();
            result.resolve({ ok: true, relay: { source: 'admin', url: saved.url, active: saved } });
            await settle();
            expect(page.attributes('data-step')).toBe('closed');
            expect(document.activeElement).toBe(other);
        } finally {
            page.unmount();
            other.remove();
        }
    });

    it('asks before turning it off', async () => {
        const page = await open({ source: 'admin', url: saved.url, active: saved });
        await page.get('[data-off]').trigger('click');
        expect(post).not.toHaveBeenCalled();
        expect(page.text()).toContain('Linked devices stay linked');
        await page.get('[data-confirm-off]').trigger('click');
        await settle();
        expect(post).toHaveBeenCalledWith({ action: 'off' });
        expect(page.find('[data-continue]').exists()).toBe(true);
    });

    it('only shows a relay from the server’s own settings', async () => {
        check.checkRelay.mockResolvedValueOnce({ ok: true });
        const page = await open({ source: 'settings', url: saved.url });
        expect(page.text()).toContain('Set by your server’s settings.');
        expect(page.findAll('button')).toHaveLength(0);
        expect(page.get('[role=status]').text()).toContain('Working');
        check.checkRelay.mockResolvedValueOnce({ ok: false, reason: 'no_way_back' });
        const down = await open({ source: 'settings', url: saved.url });
        expect(down.get('[role=status]').text()).toContain('The relay isn’t working.');
        expect(check.checkRelay).toHaveBeenLastCalledWith({ active: true });
    });
});
