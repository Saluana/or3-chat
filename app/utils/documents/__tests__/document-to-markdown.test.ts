import type { JSONContent } from '@tiptap/core';
import { expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('~/db/files', () => ({ getFileBlob: storage.read }));
import { documentToMarkdown } from '../document-to-markdown';
const content = { type: 'doc', content: [{ type: 'or3Image', attrs: { hash: 'saved-image', alt: 'A <photo>', width: 50 } }] };
it('bounds simultaneous reads and embeds every reference, including duplicates', async () => {
    let busy = 0;
    let peak = 0;
    storage.read.mockReset().mockImplementation(async () => {
        peak = Math.max(peak, ++busy);
        await new Promise(resolve => setTimeout(resolve, 5));
        busy--;
        return new Blob(['image-bytes'], { type: 'image/png' });
    });
    const images = Array.from({ length: 10 }, (_, i) => ({
        type: 'or3Image', attrs: { hash: 'image-' + i % 7, width: 50 },
    }));
    const result = await documentToMarkdown({ type: 'doc', content: images });
    expect(storage.read).toHaveBeenCalledTimes(7);
    expect(peak).toBe(3);
    expect(result.match(/data:image\/png;base64/g)).toHaveLength(10);
    storage.read.mockReset();
});

async function roundTripParagraph(content: JSONContent[]) {
    const { markdownToTipTapDoc } = await import('~/utils/chat/markdownToTipTapDoc');
    const markdown = await documentToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content }] });
    return markdownToTipTapDoc(markdown).content;
}

it('keeps literal HTML entities in prose when a Markdown download is reopened', async () => {
    const text = 'Use &lt; for <, &#62; for > and &amp; for &.';
    const content = [{ type: 'text', text }];
    expect(await roundTripParagraph(content)).toEqual([{ type: 'paragraph', content }]);
});

it.each([
    ['https://example.org/~alice/_draft', 'https://example.org/~alice/_draft'],
    ['Report', 'https://example.org/Quarter 1.pdf'],
])('preserves the link label and destination for %s', async (text, href) => {
    const result = await roundTripParagraph([{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }]);
    expect(result?.[0]?.content?.[0]).toMatchObject({
        text, marks: [{ type: 'link', attrs: { href: new URL(href).href } }],
    });
});

it('keeps a literal heading marker after a hard break inside one paragraph', async () => {
    const content = [{ type: 'text', text: 'Ticket' }, { type: 'hardBreak' }, { type: 'text', text: '# 1234' }];
    expect(await roundTripParagraph(content)).toEqual([{ type: 'paragraph', content }]);
});

it.each([
    ['left', 'margin-left:0;margin-right:auto'],
    ['center', 'margin-left:auto;margin-right:auto'],
    ['right', 'margin-left:auto;margin-right:0'],
])('exports actual image bytes and %s alignment in the document download', async (align, margins) => {
    storage.read.mockResolvedValueOnce(new Blob(['image-bytes'], { type: 'image/png' }));
    const result = await documentToMarkdown({ ...content, content: [{ ...content.content[0]!, attrs: { ...content.content[0]!.attrs, align } }] });
    expect(result).toContain('data:image/png;base64,aW1hZ2UtYnl0ZXM=');
    expect(result).toContain('A &lt;photo&gt;');
    expect(result).toContain('width:50%');
    expect(result).toContain(margins);
});
it('refuses an incomplete export when a referenced image is unavailable', async () => {
    storage.read.mockResolvedValueOnce(null);
    await expect(documentToMarkdown(content)).rejects.toThrow();
});

it('embeds local images when a table falls back to HTML', async () => {
    storage.read.mockResolvedValueOnce(new Blob(['image-bytes'], { type: 'image/png' }));
    const markdown = await documentToMarkdown({ type: 'doc', content: [
        { type: 'table', content: [
            { type: 'tableRow', content: [
                { type: 'tableCell', content: content.content },
            ] },
        ] },
    ] });

    const html = new DOMParser().parseFromString(markdown, 'text/html');
    const image = html.querySelector('td img');
    expect(image?.getAttribute('src')).toBe('data:image/png;base64,aW1hZ2UtYnl0ZXM=');
    expect(image?.getAttribute('alt')).toBe('A <photo>');
    expect(image?.getAttribute('style')).toMatch(/width:\s*50%/u);
    expect(markdown).not.toContain('saved-image');
});

it('exports table cells with pipes, line breaks and alignment as one valid table', async () => {
    const cell = (type: string, content: object[], align?: string) => ({ type, attrs: { colspan: 1, rowspan: 1, colwidth: null, align }, content });
    const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
    const text = (value: string, mark?: string) => ({ type: 'text', text: value, ...(mark && { marks: [{ type: mark }] }) });
    const markdown = await documentToMarkdown({ type: 'doc', content: [{ type: 'table', content: [
        { type: 'tableRow', content: [cell('tableHeader', [paragraph(text('Shell'))], 'center'), cell('tableHeader', [paragraph(text('Use'))])] },
        { type: 'tableRow', content: [cell('tableCell', [paragraph(text('a | b', 'code'))], 'center'), cell('tableCell', [paragraph(text('x | y')), paragraph(text('z'))])] },
    ] }] });
    expect(markdown.trimEnd()).toBe('| Shell | Use |\n| :---: | --- |\n| `a \\| b` | x \\| y<br>z |');
});

it('round-trips a fenced Markdown example and the text following it', async () => {
    const { markdownToTipTapDoc } = await import('~/utils/chat/markdownToTipTapDoc');
    const example = 'Sample:\n````js\nalert(1)\n````\nEnd of example';
    const markdown = await documentToMarkdown({ type: 'doc', content: [
        { type: 'codeBlock', attrs: { language: 'markdown' }, content: [{ type: 'text', text: example }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
    ] });

    expect(markdownToTipTapDoc(markdown).content).toMatchObject([
        { type: 'codeBlock', attrs: { language: 'markdown' }, content: [{ text: example }] },
        { type: 'paragraph', content: [{ text: 'After' }] },
    ]);
});
