import { afterEach, expect, it, vi } from 'vitest';
import install from '../extensions/install.post';
import { fetchZipFromUrl } from '../../../admin/extensions/url-fetch';

vi.mock('h3', async importOriginal => ({
    ...await importOriginal<typeof import('h3')>(),
    getRequestHeader: () => 'application/json',
    readBody: async () => ({ url: 'https://example.com/plugin.zip', expectedKind: 'plugin' }),
}));
vi.mock('../../../admin/api', () => ({ requireAdminApiContext: async () => ({}) }));
vi.mock('../../../admin/auth/rate-limit', () => ({ getClientIp: () => 'test' }));
vi.mock('../../../utils/rate-limit', () => ({ checkRateLimit: async () => true }));
vi.mock('../../../admin/extensions/url-fetch', () => ({ fetchZipFromUrl: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it('passes the configured archive cap to the downloader before reading any URL', async () => {
    vi.stubGlobal('useRuntimeConfig', () => ({ admin: { extensionMaxZipBytes: '12345' } }));
    vi.mocked(fetchZipFromUrl).mockRejectedValue(new Error('too large'));
    await expect(install({} as never)).rejects.toMatchObject({ statusCode: 422 });
    expect(fetchZipFromUrl).toHaveBeenCalledWith('https://example.com/plugin.zip', { maxBytes: 12345 });
});
