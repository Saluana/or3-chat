import { expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import uninstall from '../../../api/admin/extensions/uninstall.post';

vi.mock('../../api', () => ({ requireAdminApi: vi.fn() }));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        public: { or3: { site: { defaultTheme: ' Custom ' } } },
    }),
}));
vi.mock('h3', async (importOriginal) => ({
    ...(await importOriginal<typeof import('h3')>()),
    readBody: async () => ({ kind: 'theme', id: 'custom' }),
}));

it('rejects removal of the effective site default with HTTP 400', async () => {
    await expect(uninstall({} as H3Event)).rejects.toMatchObject({
        statusCode: 400,
        statusMessage:
            'Choose a different site default in UI & Branding before removing this theme.',
    });
});
