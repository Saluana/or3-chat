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
it('keeps literal HTML entities in prose when a Markdown download is reopened', async () => {
    const { markdownToTipTapDoc } = await import('~/utils/chat/markdownToTipTapDoc');
    const text = 'Use &lt; for <, &#62; for > and &amp; for &.';
    const markdown = await documentToMarkdown({ type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text }] },
    ] });
    expect(markdownToTipTapDoc(markdown).content?.[0]?.content?.[0]?.text).toBe(text);
});

it('preserves a URL used as its own link label without Markdown backslashes', async () => {
    const { markdownToTipTapDoc } = await import('~/utils/chat/markdownToTipTapDoc');
    const href = 'https://example.org/~alice/_draft';
    const markdown = await documentToMarkdown({ type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }] },
    ] });
    expect(markdownToTipTapDoc(markdown).content?.[0]?.content?.[0]).toMatchObject({
        text: href, marks: [{ type: 'link', attrs: { href } }],
    });
});

it('keeps a literal heading marker after a hard break inside one paragraph', async () => {
    const { markdownToTipTapDoc } = await import('~/utils/chat/markdownToTipTapDoc');
    const paragraph = { type: 'paragraph', content: [
        { type: 'text', text: 'Ticket' }, { type: 'hardBreak' }, { type: 'text', text: '# 1234' },
    ] };
    const markdown = await documentToMarkdown({ type: 'doc', content: [paragraph] });
    expect(markdownToTipTapDoc(markdown).content).toEqual([paragraph]);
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
