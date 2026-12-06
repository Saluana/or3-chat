import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMessageMediaPrefetchController } from '../useMessageMediaPrefetch';
import { setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { useThumbnailUrlCache } from '~/composables/core/useThumbnailUrlCache';

const controllers: ReturnType<typeof createMessageMediaPrefetchController>[] = [];
function createController(options: Parameters<typeof createMessageMediaPrefetchController>[0]) {
    const controller = createMessageMediaPrefetchController(options);
    controllers.push(controller);
    return controller;
}
afterEach(() => {
    for (const controller of controllers.splice(0)) controller.dispose();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb('prefetch-isolation-a');
    evictWorkspaceDb('prefetch-isolation-b');
});

type PreviewLoader = Parameters<ReturnType<typeof useThumbnailUrlCache>['ensure']>[1];

function createCache() {
    const states = new Map<string, { status: 'ready' | 'error' }>();
    return {
        states,
        get: vi.fn((hash: string) => states.get(hash)),
        ensure: vi.fn(async (
            hash: string,
            loader: PreviewLoader
        ) => {
            const blob = await loader(() => true, new AbortController().signal);
            if (blob) states.set(hash, { status: 'ready' });
            return states.get(hash);
        }),
        retain: vi.fn(),
        release: vi.fn(),
        setIntrinsicSize: vi.fn(),
    };
}

describe('message media prefetch controller', () => {
    it('reloads a desired image when its sole-owner load was canceled during a range change', async () => {
        const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:replacement');
        const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const cache = useThumbnailUrlCache();
        let finishOld!: (blob: Blob) => void;
        const png = () => new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
        const loadBlob = vi.fn().mockImplementationOnce(() => new Promise<Blob>(resolve => { finishOld = resolve; })).mockImplementation(async () => png());
        const controller = createController({ cache, loadMeta: async () => ({ kind: 'image' }), loadBlob });
        const messages = [{ role: 'assistant', file_hashes: ['race-hash'] }];
        try {
            controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
            await vi.waitFor(() => expect(loadBlob).toHaveBeenCalledTimes(1));
            controller.updateRange(messages, { startIndex: 0, endIndex: -1 });
            controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
            await vi.waitFor(() => expect(cache.get('race-hash')?.url).toBe('blob:replacement'));
            finishOld(png());
            await controller.whenIdle();
            expect(cache.get('race-hash')?.url).toBe('blob:replacement');
            expect(loadBlob).toHaveBeenCalledTimes(2);
            expect(revokeUrl).not.toHaveBeenCalledWith('blob:replacement');
        } finally {
            finishOld?.(png());
            controller.dispose();
            setActiveWorkspaceDb('prefetch-isolation-a');
            createUrl.mockRestore();
            revokeUrl.mockRestore();
        }
    });

    it('prefetches distinct user thumbnail and assistant original variants', async () => {
        const cache = createCache();
        const controller = createController({ cache, loadMeta: async () => ({ kind: 'image' }),
            loadBlob: async () => new Blob(['image'], { type: 'image/png' }) });
        controller.updateRange([{ role: 'user', file_hashes: ['same'] }, { role: 'assistant', file_hashes: ['same'] }], { startIndex: 0, endIndex: 1 });
        await controller.whenIdle();
        expect(cache.states.has('attachment-thumb:same')).toBe(true);
        expect(cache.states.has('same')).toBe(true);
        controller.updateRange([{ role: 'user', file_hashes: ['same'] }], { startIndex: 0, endIndex: 0 });
        expect(cache.release).toHaveBeenCalledWith('same');
    });

    it.each(['user', 'assistant'] as const)('warms the visible images for a %s message', async role => {
        const cache = createCache();
        const controller = createController({ cache, loadMeta: async () => ({ kind: 'image' }),
            loadBlob: async () => new Blob(['image'], { type: 'image/png' }) });
        const hashes = Array.from({ length: 7 }, (_, index) => `hash-${index}`);
        controller.updateRange([{ role, file_hashes: hashes }], { startIndex: 0, endIndex: 0 });
        await controller.whenIdle();
        expect(cache.ensure.mock.calls.map(call => call[0])).toEqual(role === 'assistant' ? hashes : hashes.slice(0, 4).map(hash => `attachment-thumb:${hash}`));
    });

    // Virtual-range updates may repeat before the first metadata read finishes.
    it('keeps one pending load per image across repeated range updates', async () => {
        const cache = createCache();
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const loadMeta = vi.fn(async () => { await gate; return { kind: 'image' }; });
        const controller = createController({ cache, loadMeta,
            loadBlob: async () => new Blob(['image'], { type: 'image/png' }) });
        for (let i = 0; i < 10; i++) controller.updateRange([{ role: 'assistant', file_hashes: ['shared'] }], { startIndex: 0, endIndex: 0 });
        release(); await controller.whenIdle();
        expect(loadMeta).toHaveBeenCalledOnce();
        expect(cache.ensure).toHaveBeenCalledOnce();
    });

    it('limits image work to four concurrent loads', async () => {
        const cache = createCache();
        let active = 0;
        let maxActive = 0;
        const controller = createController({
            cache,
            concurrency: 4,
            loadMeta: async () => ({ kind: 'image', width: 640, height: 480 }),
            loadBlob: async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((resolve) => setTimeout(resolve, 1));
                active--;
                return new Blob(['image'], { type: 'image/png' });
            },
        });
        const messages = Array.from({ length: 12 }, (_, index) => ({
            file_hashes: [`hash-${index}`],
        }));

        controller.updateRange(messages, { startIndex: 0, endIndex: 11 });
        await controller.whenIdle();

        expect(maxActive).toBe(4);
        expect(cache.ensure).toHaveBeenCalledTimes(12);
        expect(cache.setIntrinsicSize).toHaveBeenCalledWith(
            'attachment-thumb:hash-0',
            640,
            480
        );
    });

    it('deduplicates hashes and releases resources outside the range', async () => {
        const cache = createCache();
        const controller = createController({
            cache,
            loadMeta: async () => ({ kind: 'image' }),
            loadBlob: async () => new Blob(['image'], { type: 'image/png' }),
        });
        const messages = [
            { role: 'assistant', file_hashes: ['shared', 'first'] },
            { role: 'assistant', file_hashes: JSON.stringify(['shared', 'second']) },
        ];

        controller.updateRange(messages, { startIndex: 0, endIndex: 1 });
        await controller.whenIdle();
        expect(cache.retain).toHaveBeenCalledTimes(3);

        controller.updateRange(messages, { startIndex: 1, endIndex: 1 });
        expect(cache.release).toHaveBeenCalledWith('first');
        expect(cache.release).not.toHaveBeenCalledWith('shared');

        controller.dispose();
        expect(cache.release).toHaveBeenCalledWith('shared');
        expect(cache.release).toHaveBeenCalledWith('second');
    });

    it('drops stale queued work and ignores non-image metadata on reset', async () => {
        const cache = createCache();
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const loadBlob = vi.fn(async (hash: string) => {
            if (hash === 'old') await firstGate;
            return new Blob(['image'], { type: 'image/png' });
        });
        const controller = createController({
            cache,
            concurrency: 1,
            loadMeta: async (hash) => ({
                kind: hash === 'pdf' ? 'pdf' : 'image',
            }),
            loadBlob,
        });

        controller.updateRange(
            [{ role: 'assistant', file_hashes: ['old'] }, { role: 'assistant', file_hashes: ['never'] }],
            { startIndex: 0, endIndex: 1 }
        );
        await Promise.resolve();
        controller.reset();
        controller.updateRange(
            [{ role: 'assistant', file_hashes: ['fresh', 'pdf'] }],
            { startIndex: 0, endIndex: 0 }
        );
        releaseFirst();
        await controller.whenIdle();

        expect(loadBlob).not.toHaveBeenCalledWith('never');
        expect(loadBlob).toHaveBeenCalledWith('fresh');
        expect(loadBlob).not.toHaveBeenCalledWith('pdf');
        expect(cache.release).toHaveBeenCalledWith('old');
        expect(cache.release).toHaveBeenCalledWith('pdf');
    });

    it('does not prefetch generic or unsupported image MIME attachments', async () => {
        const cache = createCache();
        const loadMeta = vi.fn(async (hash: string) =>
            hash === 'generic-png'
                ? { kind: 'file', mime_type: 'image/png' }
                : { kind: 'image', mime_type: 'image/svg+xml' }
        );
        const loadBlob = vi.fn(async () =>
            new Blob(['bytes'], { type: 'image/png' })
        );
        const controller = createController({
            cache,
            loadMeta,
            loadBlob,
        });

        controller.updateRange(
            [{ role: 'assistant', file_hashes: ['generic-png', 'svg-image'] }],
            { startIndex: 0, endIndex: 0 }
        );
        await controller.whenIdle();

        expect(loadMeta).toHaveBeenCalledTimes(2);
        expect(loadBlob).not.toHaveBeenCalled();
        expect(cache.ensure).not.toHaveBeenCalled();
    });

    it.each(['changed', 'returned'] as const)('discards held prefetch metadata when the workspace is %s while thread/hash identifiers remain unchanged', async change => {
        setActiveWorkspaceDb('prefetch-isolation-a');
        const cache = createCache();
        let finish!: (meta: { kind: string; width: number; height: number }) => void;
        const loadMeta = vi.fn()
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
            .mockResolvedValue({ kind: 'image', width: 200, height: 300 });
        const loadBlob = vi.fn(async () => new Blob(['current-scope'], { type: 'image/png' }));
        const controller = createController({ cache, concurrency: 1, loadMeta, loadBlob });
        const messages = [{ role: 'assistant', file_hashes: ['shared'] }];
        controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
        await vi.waitFor(() => expect(loadMeta).toHaveBeenCalledOnce());
        setActiveWorkspaceDb('prefetch-isolation-b');
        if (change === 'returned') setActiveWorkspaceDb('prefetch-isolation-a');
        controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
        finish({ kind: 'image', width: 100, height: 100 });
        await controller.whenIdle();
        expect(cache.ensure).toHaveBeenCalledOnce();
        expect(cache.setIntrinsicSize).toHaveBeenCalledExactlyOnceWith('shared', 200, 300);
        expect(loadBlob).toHaveBeenCalledOnce();
        expect(cache.release).toHaveBeenCalledExactlyOnceWith('shared');
        expect(cache.retain).toHaveBeenCalledTimes(2);
    });

    it('cannot release a same-hash retention acquired by a newer epoch', async () => {
        const cache = createCache();
        let releaseOldMeta!: () => void;
        const oldMetaGate = new Promise<void>((resolve) => {
            releaseOldMeta = resolve;
        });
        let metaCalls = 0;
        const controller = createController({
            cache,
            concurrency: 1,
            loadMeta: async () => {
                metaCalls++;
                if (metaCalls === 1) await oldMetaGate;
                return { kind: 'image' };
            },
            loadBlob: async () =>
                new Blob(['image'], { type: 'image/png' }),
        });
        const messages = [{ role: 'assistant', file_hashes: ['shared'] }];

        controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
        await Promise.resolve();
        controller.reset();
        controller.updateRange(messages, { startIndex: 0, endIndex: 0 });
        releaseOldMeta();
        await controller.whenIdle();

        expect(cache.retain).toHaveBeenCalledTimes(2);
        expect(cache.release).toHaveBeenCalledTimes(1);
        expect(cache.release).toHaveBeenCalledWith('shared');
        expect(cache.ensure).toHaveBeenCalledTimes(1);
    });
});
