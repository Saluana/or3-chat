import { describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

const { selected, offer } = vi.hoisted(() => ({
    selected: vi.fn(),
    offer: vi.fn(),
}));

vi.mock('h3', async (importOriginal) => ({
    ...await importOriginal<typeof import('h3')>(),
    getRequestURL: (event: H3Event) => new URL(event.path, 'https://shop.example'),
    setResponseHeader: vi.fn(),
}));
vi.mock('~~/server/auth/session', () => ({
    resolveSessionContext: async () => ({ authenticated: true, user: { id: 'member' } }),
}));
vi.mock('~~/server/shop/access', () => ({ offerFor: offer }));
vi.mock('~~/server/admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class { readSelected = selected; },
}));
vi.mock('../runtime/server/runtime', () => ({
    useBillingService: () => ({ store: { status: () => ({ allowed: false }) } }),
}));
vi.mock('../runtime/server/trial', () => ({ ensureTrial: vi.fn() }));

import middleware from '../runtime/server/middleware';

describe('hosted admission before plugin dispatch', () => {
    it.each([
        ['POST', '/api/plugins/acme.notes/save', true, true],
        ['PATCH', '/api/plugins/acme.notes/save', true, false],
        ['POST', '/api/plugins/acme.notes/other', true, false],
        ['POST', '/api/plugins/acme.notes/save', false, false],
        ['POST', '/api/plugins/connections/test', true, false],
        ['POST', '/api/documents/save', true, false],
    ])('%s %s with Shop offer %s admits %s', async (method, path, hasOffer, admits) => {
        offer.mockResolvedValue(hasOffer ? { terms: { kind: 'free' } } : null);
        selected.mockResolvedValue({
            status: 'ready',
            packageDigest: `sha256-${'0'.repeat(64)}`,
            routes: [{ method: 'POST', path: '/save' }, { method: 'POST', path: '/test' }],
        });
        const event = { method, path, context: {} } as H3Event;
        if (admits) await expect(middleware(event)).resolves.toBeUndefined();
        else await expect(middleware(event)).rejects.toMatchObject({ statusCode: 402 });
    });
});
