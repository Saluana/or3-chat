import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { loadDocumentEditorExtensions } from '../document-editor-schema';
import { documentNodeText, normalizedContent } from '../document-content';
import { isAllowedDocumentHref } from '../document-href';
import { parseNativeDocumentContent } from '../validate-document-content';
import { markdownToTipTapDoc } from '~/utils/chat/markdownToTipTapDoc';

let editor: Editor | undefined;
afterEach(() => { editor?.destroy(); editor = undefined; });

async function makeEditor(content: string | JSONContent = '<p></p>') {
    const element = document.createElement('div');
    document.body.append(element);
    editor = new Editor({ element, extensions: await loadDocumentEditorExtensions(), content });
    return editor;
}
function paste(current: Editor, text: string) {
    current.view.pasteText(text, new Event('paste') as ClipboardEvent);
}
const linked = (href: string): JSONContent => ({ type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'Call ' },
    { type: 'text', text: 'us', marks: [{ type: 'bold' }, { type: 'link', attrs: { href } }] },
] }] });

describe('document link policy', () => {
    it.each(['tel:+15551234', 'sms:+15551234', 'ftp://files.example.com/a'])('keeps pasted %s text without a link the document could not reopen', async href => {
        const current = await makeEditor();
        current.commands.insertContent(`<p><a href="${href}">contact</a></p>`);
        expect(current.getText()).toContain('contact');
        expect(JSON.stringify(current.getJSON())).not.toContain('"link"');
        expect(() => parseNativeDocumentContent(current.schema, current.getJSON())).not.toThrow();
    });

    it('does not link selected text to a pasted address the document rejects', async () => {
        const current = await makeEditor('<p>selected</p>');
        current.commands.setTextSelection({ from: 1, to: 9 });
        paste(current, 'ftp://files.example.com/a');
        expect(() => parseNativeDocumentContent(current.schema, current.getJSON())).not.toThrow();
    });

    it('still links selected text to a pasted web address', async () => {
        const current = await makeEditor('<p>selected</p>');
        current.commands.setTextSelection({ from: 1, to: 9 });
        paste(current, 'https://example.com/a');
        expect(current.getText()).toContain('selected');
        expect(current.getAttributes('link').href).toBe('https://example.com/a');
    });

    it('opens a stored document that holds a rejected link, keeping its text and other marks', async () => {
        const stored = linked('tel:+15551234');
        const { schema } = await makeEditor();
        expect(() => parseNativeDocumentContent(schema, stored)).toThrow(/unsafe link/u);
        const opened = parseNativeDocumentContent(schema, normalizedContent(stored));
        expect(opened.content?.[0]?.content).toEqual([
            { type: 'text', text: 'Call ' },
            { type: 'text', text: 'us', marks: [{ type: 'bold' }] },
        ]);
    });

    it('returns allowed content unchanged', () => {
        const stored = linked('https://example.com');
        expect(normalizedContent(stored)).toBe(stored);
    });

    it('rejects a script address hidden behind control characters', () => {
        expect(isAllowedDocumentHref('\u0001javascript:alert(1)')).toBe(false);
        expect(isAllowedDocumentHref('java\u0000script:alert(1)')).toBe(false);
    });

    it.each(['[call](tel:+15551234)', '[file](ftp://files.example.com/a)'])('creates an openable document from a reply with %s', async source => {
        const { schema } = await makeEditor();
        const created = markdownToTipTapDoc(source);
        expect(() => parseNativeDocumentContent(schema, created)).not.toThrow();
    });
});

describe('document images from other sources', () => {
    it('ignores a pasted image figure that names no saved file', async () => {
        const current = await makeEditor();
        current.commands.insertContent('<figure data-or3-image=""></figure><p>after</p>');
        expect(JSON.stringify(current.getJSON())).not.toContain('or3Image');
        expect(() => parseNativeDocumentContent(current.schema, current.getJSON())).not.toThrow();
    });

    it('keeps a saved image through copy and paste', async () => {
        const current = await makeEditor({ type: 'doc', content: [{ type: 'or3Image', attrs: { hash: 'saved', alt: 'Photo', width: 50 } }] });
        const html = current.getHTML();
        current.commands.setContent(html);
        expect(current.getJSON().content?.[0]).toMatchObject({ type: 'or3Image', attrs: { hash: 'saved', width: 50 } });
    });

    it('turns a remote image in a reply into a link instead of dropping it', () => {
        const text = JSON.stringify(markdownToTipTapDoc('See ![A chart](https://example.com/chart.png) here'));
        expect(text).toContain('A chart');
        expect(text).toContain('https://example.com/chart.png');
        const nested = JSON.stringify(markdownToTipTapDoc('[![Badge](https://example.com/b.png)](https://example.com/page)'));
        expect(nested).toContain('Badge');
        expect(nested).toContain('https://example.com/page');
        expect(nested).not.toContain('b.png');
        expect(JSON.stringify(markdownToTipTapDoc('![file-hash:abc](data:image/gif;base64,R0lGOD)'))).not.toContain('file-hash');
    });
});

describe('documentNodeText', () => {
    const text = (value: string, bold = false): JSONContent => ({ type: 'text', text: value, ...(bold && { marks: [{ type: 'bold' }] }) });
    const paragraph = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });
    it('joins formatted runs without inventing spaces', () => {
        expect(documentNodeText({ type: 'heading', content: [text('Hel'), text('lo', true)] })).toBe('Hello');
    });
    it('separates list items and line breaks', () => {
        expect(documentNodeText({ type: 'bulletList', content: [
            { type: 'listItem', content: [paragraph(text('one'))] },
            { type: 'listItem', content: [paragraph(text('two'), { type: 'hardBreak' }, text('three'))] },
        ] }, '\n')).toBe('one\ntwo\nthree');
    });
});
