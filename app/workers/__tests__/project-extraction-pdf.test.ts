import { afterEach, expect, it, vi } from 'vitest';

// PDF.js output for a price whose integer part is bold and a brand
// whose final digit is bold. The word space is a separate text item.
const items = [
    { str: 'Cost:' }, { str: ' ' }, { str: '123' }, { str: '.45 USD', hasEOL: true },
    { str: 'OR' }, { str: '3' },
];
vi.mock('mammoth', () => ({ default: {} }));
vi.mock('pdfjs-dist', () => ({
    GlobalWorkerOptions: {},
    getDocument: () => ({
        promise: Promise.resolve({
            numPages: 1,
            getPage: () => ({ getTextContent: () => ({ items }), cleanup() {} }),
        }),
        destroy() {},
    }),
}));

afterEach(() => vi.unstubAllGlobals());

it('keeps PDF words and amounts intact across font changes', async () => {
    const worker = {
        onmessage: null as null | ((event: MessageEvent) => Promise<void>),
        postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    await import('../project-extraction.worker');
    await worker.onmessage!(new MessageEvent('message', {
        data: { name: 'invoice.pdf', bytes: new ArrayBuffer(0) },
    }));
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: 'Cost: 123.45 USD\nOR3\n\n',
    }));
});
