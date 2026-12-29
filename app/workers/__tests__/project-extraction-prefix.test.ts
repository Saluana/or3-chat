import { afterEach, expect, it, vi } from 'vitest';

vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: {},
    getDocument: () => ({
        promise: Promise.resolve({
            numPages: 2,
            getPage: (number: number) => ({
                getTextContent: () => ({ items: [{ str: number === 1 ? 'cost €50' : '99' }] }),
                cleanup() {},
            }),
        }),
        destroy() {},
    }),
}));
vi.mock('mammoth', () => ({ default: {} }));

afterEach(() => vi.unstubAllGlobals());

it('keeps a contiguous PDF prefix when a byte limit splits a character', async () => {
    const worker = {
        onmessage: null as null | ((event: MessageEvent) => Promise<void>),
        postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    await import('../project-extraction.worker');
    await worker.onmessage!(new MessageEvent('message', {
        data: { name: 'prices.pdf', bytes: new ArrayBuffer(0), maxText: 7 },
    }));

    expect(worker.postMessage).toHaveBeenCalledWith({
        ok: true, text: 'cost ', partial: true,
        locations: [{ label: 'Page 1', start: 0, end: 5 }],
    });
});
