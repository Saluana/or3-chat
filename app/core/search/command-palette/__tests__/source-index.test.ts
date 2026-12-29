import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaletteResource } from '../types';

const resources: PaletteResource[] = [
    {
        key: 'chat:1',
        sourceId: 'chat',
        categoryId: 'chat',
        recordId: '1',
        title: 'Unrelated title',
        content: 'unique body phrase alpha',
        updatedAt: 2,
        primaryAction: {
            id: 'open',
            label: 'Open',
            target: { kind: 'chat', threadId: '1', destination: 'active' },
        },
    },
    {
        key: 'chat:2',
        sourceId: 'chat',
        categoryId: 'chat',
        recordId: '2',
        title: 'alpha title',
        content: 'other content',
        updatedAt: 1,
        primaryAction: {
            id: 'open',
            label: 'Open',
            target: { kind: 'chat', threadId: '2', destination: 'active' },
        },
    },
];

describe('PaletteSourceIndex', () => {
    it('filters project membership before the fallback result limit', async () => {
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        await index.replaceAll(resources);
        const result = await index.search({
            term: 'alpha', limit: 1, forceFallback: true,
            accepts: (resource: PaletteResource) => resource.recordId === '1',
        });
        expect(result.results.map((item) => item.recordId)).toEqual(['1']);
    });

    beforeEach(() => {
        vi.resetModules();
    });

    it('retains unchanged chat chunks while replacing resources and invalidating stale scores', async () => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        const rows = Array.from({ length: 32 }, (_, i) => ({
            ...resources[0]!, key: `chat:${i}`, recordId: String(i),
            content: 'commonword '.repeat(400) + 'oldtoken', revision: '1',
            updatedAt: i === 24 ? 3 : 2,
        }));
        await index.replaceAll(rows);
        const insert = vi.spyOn(orama, 'insertDocumentsBatched');
        const remove = vi.spyOn(orama, 'removeDoc');
        try {
            const query = { term: 'commonword', limit: 8 };
            const before = await index.search(query);
            expect(before.usingFallback).toBe(false);
            // The newer 25th resource must stay outside Orama's first page.
            expect(before.results.map(hit => hit.key)).not.toContain('chat:24');
            const pending = index.search(query);
            const replacement = { ...rows[0]! };
            await index.upsertResource(replacement);
            await expect(pending).rejects.toThrow('changed while scoring');
            expect(index.getResource(replacement.key)).toBe(replacement);
            expect((await index.search({ term: '', limit: 2 })).results[1]?.key).toBe('chat:1');
            expect(await index.search(query)).toEqual(before);
            for (const row of rows.slice(1)) await index.upsertResource({ ...row });
            expect(insert).not.toHaveBeenCalled();
            expect(remove).not.toHaveBeenCalled();

            const annotated = { ...replacement, metadata: { messageCount: 1 } };
            await index.upsertResource(annotated);
            expect((await index.search(query)).snapshots.get(annotated.key)?.metadata).toEqual(annotated.metadata);
            expect(insert).not.toHaveBeenCalled();

            annotated.content = annotated.content.replace('oldtoken', 'newtoken');
            await index.upsertResource({ ...annotated, metadata: { messageCount: 2 } });
            expect(insert).toHaveBeenCalledTimes(1);
            expect(remove).toHaveBeenCalledTimes(2);
            const scoped = { accepts: (row: PaletteResource) => row.key === replacement.key };
            expect((await index.search({ term: 'oldtoken', ...scoped })).results).toEqual([]);
            expect((await index.search({ term: 'newtoken', ...scoped })).results[0]?.metadata).toEqual({ messageCount: 2 });
        } finally {
            insert.mockRestore();
            remove.mockRestore();
            index.dispose();
        }
    });

    it('never returns obsolete body text when chunk removal fails during an edit', async () => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        const row = resources[0]!;
        await index.replaceAll([row]);
        const remove = vi.spyOn(orama, 'removeDoc').mockRejectedValueOnce(new Error('Remove failed'));
        try {
            await index.upsertResource({ ...row, content: 'replacement', revision: 'new' });
            expect((await index.search({ term: 'unique' })).results).toEqual([]);
            expect((await index.search({ term: 'replacement' })).results[0]?.key).toBe(row.key);
        } finally { remove.mockRestore(); index.dispose(); }
    });

    it('does not reuse unbuilt, removed or plugin chunks', async () => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        const insert = vi.spyOn(orama, 'insertDocumentsBatched');
        const row = resources[0]!;
        try {
            const signal = AbortSignal.abort();
            await index.replaceAll([row], { signal });
            await index.upsertResource(row);
            await expect(index.upsertResource(row, { signal })).rejects.toMatchObject({ name: 'AbortError' });
            expect((await index.search({ term: 'unique' })).results[0]?.key).toBe(row.key);
            await index.removeResource(row.key);
            await index.upsertResource(row);
            const plugin = { ...row, pluginGeneration: 1 };
            await index.upsertResource(plugin);
            await index.upsertResource(plugin);
            expect(insert).toHaveBeenCalledTimes(4);
        } finally {
            insert.mockRestore();
            index.dispose();
        }
    });

    it.each(['abort', 'failure'])('rebuilds all chunks after %s between real Orama batches', async mode => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const insert = orama.insertDocumentsBatched;
        const controller = new AbortController();
        const batches = vi.spyOn(orama, 'insertDocumentsBatched').mockImplementationOnce(
            (db, docs, options) => insert(db, docs, { ...options, onBatchComplete: () => {
                if (mode === 'failure') throw new Error('Interrupted batch');
                controller.abort();
            } })
        );
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        const resource = { ...resources[0]!, content: 'prefixword '.repeat(30000) + 'finalneedle' };
        try {
            await expect(index.upsertResource(resource, { signal: controller.signal })).rejects.toMatchObject({ name: mode === 'abort' ? 'AbortError' : 'Error' });
            expect(batches.mock.calls[0]![1].length).toBeGreaterThan(50);
            expect(index.resourceCount).toBe(0);
            await index.reconcileAll([resource]);
            expect(batches).toHaveBeenCalledTimes(2);
            const result = await index.search({ term: 'finalneedle' });
            expect(result.usingFallback).toBe(false);
            expect(result.results[0]?.key).toBe(resource.key);
        } finally { batches.mockRestore(); index.dispose(); }
    });

    it('uses real Orama to return distinct resources without paging through a large conversation', async () => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const search = vi.spyOn(orama, 'searchWithIndex');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        try {
            await index.replaceAll(Array.from({ length: 9 }, (_, i) => ({
                ...resources[0]!, key: `chat:${i}`, recordId: String(i),
                content: 'commonword lorem ipsum '.repeat(i ? 1 : 10_000),
            })));
            const result = await index.search({ term: 'commonword', limit: 8 });
            expect(result.usingFallback).toBe(false);
            expect(new Set(result.results.map(hit => hit.key)).size).toBe(8);
            expect(search).toHaveBeenCalledTimes(1);
            const scoped = await index.search({ term: 'commonword', limit: 1,
                accepts: resource => resource.recordId === '8' });
            expect(scoped.results.map(hit => hit.recordId)).toEqual(['8']);
        } finally { search.mockRestore(); index.dispose(); }
    });

    it('batches sparse scope retries but ranks ties only through the filling page', async () => {
        vi.doUnmock('~/core/search/orama');
        const orama = await import('~/core/search/orama');
        const search = vi.spyOn(orama, 'searchWithIndex');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        try {
            await index.replaceAll(Array.from({ length: 120 }, (_, i) => ({
                ...resources[0]!, key: `chat:${i}`, recordId: String(i), updatedAt: i,
            })));
            // Orama breaks ties in insertion order. Page three (48–71)
            // fills both slots, including a newer hit at its very end.
            const result = await index.search({
                term: 'alpha', limit: 2,
                accepts: item => Number(item.recordId) >= 69,
            });
            expect(result.usingFallback).toBe(false);
            expect(result.results.map(hit => hit.recordId)).toEqual(['71', '70']);
            expect([...result.snapshots.keys()]).toEqual(['chat:71', 'chat:70']);
            expect(search).toHaveBeenCalledTimes(2);
            expect(search.mock.calls[0]?.[2]).toBe(24);
        } finally { search.mockRestore(); index.dispose(); }
    });

    it('finds non-Latin title and content using the real search index', async () => {
        vi.doUnmock('~/core/search/orama');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        try {
            await index.replaceAll([
                { ...resources[0]!, title: 'QA مرحبا', content: '日本語の本文' },
                { ...resources[1]!, title: 'Other conversation', content: 'unrelated' },
            ]);
            expect((await index.search({ term: 'مرحبا' })).results.map(item => item.key)).toContain('chat:1');
            expect((await index.search({ term: '日本語' })).results.map(item => item.key)).toContain('chat:1');
            expect((await index.search({ term: 'مرحبا', accepts: item => item.key !== 'chat:1' })).results).toEqual([]);
        } finally { index.dispose(); }
    });

    it('finds literal operators that the full-text tokenizer drops', async () => {
        vi.doUnmock('~/core/search/orama');
        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        try {
            await index.replaceAll([
                { ...resources[0]!, content: 'Check a === b' },
                { ...resources[1]!, content: 'Check a == b' },
            ]);
            const result = await index.search({ term: '===' });
            expect(result.results.map(item => item.key)).toEqual(['chat:1']);
        } finally { index.dispose(); }
    });

    it('falls back to substring matching when forced', async () => {
        vi.doMock('~/core/search/orama', () => ({
            createDb: vi.fn(async () => {
                throw new Error('orama down');
            }),
            insertDocumentsBatched: vi.fn(async () => undefined),
            removeDoc: vi.fn(async () => undefined),
            searchWithIndex: vi.fn(async () => {
                throw new Error('search fail');
            }),
        }));

        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        await index.replaceAll(resources);
        const result = await index.search({
            term: 'unique body',
            forceFallback: true,
        });
        expect(result.usingFallback).toBe(true);
        expect(result.results.some((r) => r.key === 'chat:1')).toBe(true);
    });

    it('paginates chunk hits until it has resource-diverse results', async () => {
        const manyResources = Array.from({ length: 9 }, (_, index) => ({
            ...resources[0]!,
            key: `chat:${index}`,
            recordId: String(index),
            title: `Thread ${index}`,
        }));
        const hit = (resourceIndex: number, chunkIndex: number) => ({
            score: 100 - resourceIndex,
            document: {
                id: `${resourceIndex}:${chunkIndex}`,
                resourceKey: `chat:${resourceIndex}`,
                recordId: String(resourceIndex),
                title: `Thread ${resourceIndex}`,
                subtitle: '',
                keywords: '',
                body: `alpha ${resourceIndex}`,
                updatedAt: resourceIndex,
                chunkIndex,
            },
        });
        const searchWithIndex = vi.fn(
            async (
                _db: unknown,
                _term: string,
                _limit: number,
                options?: { offset?: number }
            ) => ({
                hits:
                    (options?.offset ?? 0) === 0
                        ? Array.from({ length: 24 }, (_, index) => hit(0, index))
                        : Array.from({ length: 8 }, (_, index) =>
                              hit(index + 1, 0)
                          ),
            })
        );
        vi.doMock('~/core/search/orama', () => ({
            createDb: vi.fn(async () => ({ id: 'db' })),
            insertDocumentsBatched: vi.fn(async () => undefined),
            removeDoc: vi.fn(async () => undefined),
            searchWithIndex,
        }));

        const { PaletteSourceIndex } = await import('../source-index');
        const index = new PaletteSourceIndex('chat');
        await index.replaceAll(manyResources);
        const result = await index.search({ term: 'alpha', limit: 8 });

        expect(result.results).toHaveLength(8);
        expect(result.usingFallback).toBe(false);
        expect(result.results[0]?.snippet?.toLowerCase()).toContain('alpha');
        expect(new Set(result.results.map((item) => item.key)).size).toBe(8);
        expect(searchWithIndex).toHaveBeenCalledTimes(2);
    });
});
