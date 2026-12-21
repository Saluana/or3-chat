import { expect, it, vi } from 'vitest';
import { createHighlightWorkerPool, type HighlightResponse, type HighlightWorkerMessage } from '../highlight-worker-pool';
import { shikiGrammarLoaders } from '../shiki-grammars';

it('loads a grammar once across blocks and recovers after a failed import', async () => {
    const requests: string[] = [];
    const page = {
        onmessage: null as null | ((event: MessageEvent<HighlightResponse>) => void),
        postMessage(data: HighlightWorkerMessage) {
            worker.onmessage?.(new MessageEvent('message', { data: structuredClone(data) }));
        },
        terminate: vi.fn(),
    };
    const worker = {
        onmessage: null as null | ((event: MessageEvent<HighlightWorkerMessage>) => void),
        postMessage(data: HighlightResponse) {
            if ('grammar' in data) requests.push(data.grammar);
            page.onmessage?.(new MessageEvent('message', { data: structuredClone(data) }));
        },
    };
    vi.stubGlobal('self', worker);
    const pool = createHighlightWorkerPool(() => page as unknown as Worker);
    const loader = vi.spyOn(shikiGrammarLoaders, 'typescript').mockRejectedValueOnce(new Error('offline'));
    try {
        await import('../../../workers/markdown-highlight.worker');
        const input = { code: 'const x = 1', language: 'ts', theme: 'github-light' };
        await expect(pool.acquire().highlight(input)).rejects.toThrow('unavailable');
        await expect(pool.acquire().highlight(input)).resolves.toContain('shiki');
        await expect(pool.acquire().highlight({ ...input, code: 'let y = 2' })).resolves.toContain('shiki');
        expect(requests).toEqual(['typescript', 'typescript']);
    } finally {
        pool.dispose();
        loader.mockRestore();
        vi.unstubAllGlobals();
    }
});
