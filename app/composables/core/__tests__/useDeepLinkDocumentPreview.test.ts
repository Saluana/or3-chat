import { effectScope, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { useDeepLinkDocumentPreview, type DeepLinkDocumentPreviewScope } from '../useDeepLinkDocumentPreview';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('ofetch', () => ({ $fetch: fetch }));
const scope = { workspaceId: 'ws-1', principalId: 'user-1', documentId: 'doc-1', role: 'viewer', path: '/docs/doc-1', authorizationRevision: 4 };
const preview = { workspaceId: 'ws-1', documentId: 'doc-1', title: 'Example', excerpt: 'Plain text' };

function setup(initial: DeepLinkDocumentPreviewScope | null = scope) {
    const origin = ref(initial);
    const effect = effectScope();
    const result = effect.run(() => useDeepLinkDocumentPreview(() => origin.value))!;
    return { origin, result, dispose: () => effect.stop() };
}

describe('useDeepLinkDocumentPreview', () => {
    it('only requests a waiting document once and drops the excerpt when normal sync finishes', async () => {
        fetch.mockReset().mockResolvedValue(preview);
        const { origin, result, dispose } = setup();
        try {
            await vi.waitFor(() => expect(result.value).toEqual(preview));
            origin.value = { ...scope };
            expect(fetch).toHaveBeenCalledOnce();
            expect(fetch).toHaveBeenCalledWith('/api/sync/document-preview', expect.objectContaining({
                headers: { 'x-or3-account-id': 'user-1' }, cache: 'no-store', retry: 0,
            }));
            origin.value = null;
            expect(result.value).toBeNull();
        } finally { dispose(); }
    });

    it.each([
        ['navigation', { path: '/docs/second', documentId: 'second' }],
        ['workspace switch', { workspaceId: 'ws-2' }],
        ['account switch', { principalId: 'user-2' }],
        ['authorization change', { authorizationRevision: 5 }],
    ])('rejects a late response after %s', async (_, change) => {
        let respond!: (value: unknown) => void;
        fetch.mockReset().mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }))
            .mockResolvedValue(null);
        const { origin, result, dispose } = setup();
        try {
            const signal = fetch.mock.calls[0]?.[1].signal as AbortSignal;
            origin.value = { ...scope, ...change };
            expect(signal.aborted).toBe(true);
            respond(preview);
            await Promise.resolve();
            expect(result.value).toBeNull();
        } finally { dispose(); }
    });

    it('keeps the normal waiting view when the provider is unsupported or responds with the wrong document', async () => {
        for (const request of [
            () => Promise.reject(new Error('Not Found')),
            () => Promise.resolve({ ...preview, documentId: 'other' }),
        ]) {
            fetch.mockReset().mockImplementation(request);
            const { result, dispose } = setup();
            try {
                await Promise.resolve();
                expect(result.value).toBeNull();
                expect(fetch).toHaveBeenCalledOnce();
            } finally { dispose(); }
        }
    });
});
