import type { H3Event } from 'h3';
import { afterEach, expect, it, vi } from 'vitest';
import handler from '../public/[slug].get';

const commit = vi.hoisted(() => vi.fn());
vi.mock('../../../workspace-templates/access', () => ({ requireTemplateHost: vi.fn() }));
vi.mock('../../../workspace-templates/store', () => ({
    published: async (_event: H3Event, source: string) => ({ db: { commit }, source, value: '{"title":"Example"}' }),
    unavailable: () => { throw new Error('Unavailable'); },
}));

function page(ip: string, slug: string) {
    return handler({
        context: { params: { slug } },
        node: { req: { socket: { remoteAddress: ip }, headers: {} } },
    } as unknown as H3Event);
}

afterEach(() => { vi.unstubAllGlobals(); });

it('bounds view writes across templates per client while continuing to serve pages', async () => {
    vi.stubGlobal('useRuntimeConfig', () => ({ security: { proxy: { trustProxy: false } } }));
    for (let i = 0; i < 31; i++) {
        await expect(page('192.0.2.1', 'example-' + i)).resolves.toEqual({ title: 'Example' });
    }
    expect(commit).toHaveBeenCalledTimes(30);
    await page('192.0.2.2', 'new');
    expect(commit).toHaveBeenCalledTimes(31);
    expect(commit).toHaveBeenLastCalledWith({ increment: ['views:new'] });
});
