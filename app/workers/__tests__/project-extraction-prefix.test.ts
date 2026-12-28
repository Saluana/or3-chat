import { afterEach, expect, it, vi } from 'vitest';
import { zipSync } from 'fflate';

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
vi.mock('mammoth', () => ({
    default: { extractRawText: () => ({ value: 'cost €50\n\n99\n\n', messages: [] }) },
}));

afterEach(() => vi.unstubAllGlobals());

it.each(['pdf', 'docx'])('keeps a contiguous %s prefix when a byte limit splits a character', async (ext) => {
    const worker = {
        onmessage: null as null | ((event: MessageEvent) => Promise<void>),
        postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    vi.resetModules();
    await import('../project-extraction.worker');
    const bytes = ext === 'pdf' ? new ArrayBuffer(0) : zipSync({}).buffer;
    await worker.onmessage!(new MessageEvent('message', {
        data: { name: 'prices.' + ext, bytes, maxText: 7 },
    }));

    expect(worker.postMessage).toHaveBeenCalledWith({
        ok: true, text: 'cost ', partial: true,
        locations: [{ label: ext === 'pdf' ? 'Page 1' : 'Paragraph 1', start: 0, end: 5 }],
    });
});
