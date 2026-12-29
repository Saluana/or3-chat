import { afterEach, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {} }));
// Use the same ArrayBuffer reader as the browser worker.
vi.mock('mammoth', async () => vi.importActual('mammoth/mammoth.browser.js'));

afterEach(() => vi.unstubAllGlobals());

it.each([12, 100])('keeps only real DOCX paragraphs under a %i byte limit', async (maxText) => {
    vi.resetModules();
    const worker = {
        onmessage: null as null | ((event: MessageEvent) => Promise<void>),
        postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    await import('../project-extraction.worker');
    const bytes = zipSync({
        'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body>
                <w:p><w:r><w:t>One</w:t></w:r></w:p>
                <w:p/>
                <w:p><w:r><w:t>Two</w:t></w:r></w:p>
            </w:body>
        </w:document>`),
    }).buffer;
    const text = 'One\n\n\n\nTwo\n\n';
    await worker.onmessage!(new MessageEvent('message', {
        data: { bytes, name: 'sample.docx', maxText },
    }));
    expect(worker.postMessage).toHaveBeenLastCalledWith({
        ok: true, text, partial: false,
        locations: [
            { label: 'Paragraph 1', start: 0, end: 5 },
            { label: 'Paragraph 2', start: 5, end: 7 },
            { label: 'Paragraph 3', start: 7, end: 12 },
        ],
    });
});
