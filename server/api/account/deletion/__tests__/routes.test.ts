import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, toWebHandler } from 'h3';
import { registerDeletionService } from '../../../../utils/account-deletion/registry';
import available from '../availability.get';
import preview from '../preview.post';
import confirm from '../confirm.post';

const current = vi.hoisted(() => vi.fn());
vi.mock('../../../../auth/session', () => ({ resolveSessionContext: current }));

const subject = { userId: 'account-A', providerId: 'basic-auth', providerUserId: 'identity-A' };
const token = 'x'.repeat(43);
const input = { phrase: 'DELETE MY ACCOUNT', confirmation: token, reauth: 'discard-this' };
const publicReceipt = { receipt: 'opaque-receipt', status: 'accepted', acceptedAt: 10, sharedReview: false };
const service = {
    accepting: true, isClosed: () => false, identityClosed: () => false,
    preview: vi.fn(), confirm: vi.fn(),
};
const origin = 'http://synthetic.test';
const handlers = {
    availability: toWebHandler(createApp().use(available)),
    preview: toWebHandler(createApp().use(preview)),
    confirm: toWebHandler(createApp().use(confirm)),
};
const request = (route: 'preview' | 'confirm', body: unknown, overrides: Record<string, string> = {}) =>
    handlers[route](new Request(origin + '/api/account/deletion/' + route, {
        method: 'POST', body: JSON.stringify(body), headers: {
            host: 'synthetic.test', origin, 'x-or3-cloud-intent': 'mutation',
            'content-type': 'application/json', 'x-or3-account-id': subject.userId, ...overrides,
        },
    }));

describe('account deletion HTTP boundary', () => {
    let release: () => void;
    beforeEach(() => {
        current.mockReset().mockResolvedValue({ authenticated: true, provider: subject.providerId,
            providerUserId: subject.providerUserId, user: { id: subject.userId }, workspace: null });
        service.preview.mockReset().mockReturnValue({ confirmation: token, personalCount: 1 });
        service.confirm.mockReset().mockResolvedValue(publicReceipt);
        release = registerDeletionService(service);
    });
    afterEach(() => release());

    it('advertises only capability and refuses new requests when disabled', async () => {
        release();
        const result = await handlers.availability(new Request(origin + '/api/account/deletion/availability'));
        expect(result.headers.get('cache-control')).toContain('no-store');
        expect(await result.json()).toEqual({ enabled: false });
        expect((await request('preview', {})).status).toBe(404);
        expect((await request('confirm', input)).status).toBe(404);
        expect(current).not.toHaveBeenCalled();
    });

    it('binds to the session even without a selected workspace and returns a noncacheable acceptance receipt', async () => {
        const challenge = await request('preview', {});
        expect(challenge.status).toBe(200);
        expect(challenge.headers.get('cache-control')).toContain('no-store');
        expect(service.preview).toHaveBeenCalledWith(subject);
        const accepted = await request('confirm', input);
        expect(accepted.status).toBe(202);
        expect(accepted.headers.get('cache-control')).toContain('no-store');
        expect(await accepted.json()).toEqual(publicReceipt);
        expect(service.confirm).toHaveBeenCalledWith(expect.anything(), subject, input);
    });

    it('refuses missing authentication even with an otherwise valid confirmation', async () => {
        current.mockResolvedValue(null);
        for (const route of ['preview', 'confirm'] as const) {
            expect((await request(route, route === 'preview' ? {} : input)).status).toBe(401);
        }
        expect(service.confirm).not.toHaveBeenCalled();
    });

    it.each<Record<string, string>>([
        { origin: 'http://sub.synthetic.test' }, { origin: 'null' }, { 'x-or3-cloud-intent': 'read' },
        { 'content-type': 'text/plain' }, { 'x-or3-account-id': '' }, { 'x-or3-account-id': 'account-B' },
    ])('refuses invalid or stale mutation headers %o', async patch => {
        for (const route of ['preview', 'confirm'] as const) {
            const response = await request(route, route === 'preview' ? {} : input, patch);
            expect([400, 403, 409, 415]).toContain(response.status);
        }
        expect(service.preview).not.toHaveBeenCalled();
        expect(service.confirm).not.toHaveBeenCalled();
    });

    it('rejects injected scope, omitted phrase, invalid tokens and oversized bodies before dispatch', async () => {
        expect((await request('preview', { userId: 'victim' })).status).toBe(400);
        for (const body of [{ ...input, workspaceId: 'other' }, { ...input, phrase: 'delete' },
            { ...input, confirmation: 'bad' }, { ...input, providerId: 'clerk' }, { confirmation: token }]) {
            expect((await request('confirm', body)).status).toBe(400);
        }
        expect((await request('confirm', { ...input, reauth: 'p'.repeat(9000) })).status).toBe(413);
        expect(service.confirm).not.toHaveBeenCalled();
    });
});
