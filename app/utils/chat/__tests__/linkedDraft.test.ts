import { describe, expect, it } from 'vitest';
import { linkedDraft } from '../linkedDraft';

const fragment = (text: string) => '#or3-draft-' + Buffer.from(text).toString('base64url');

describe('website draft links', () => {
    it('keeps markup, Unicode and reserved URL characters as literal text', () => {
        const text = 'C++ & 50% #1 🐦 <b>hello</b> %2B';
        expect(linkedDraft(fragment(text))).toMatchObject({
            text, attachments: [], largeTextBlocks: [],
            editorJson: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
            },
        });
    });

    it('ignores empty, invalid and unrelated fragments', () => {
        for (const hash of ['', '#menu', '#or3-draft-', '#or3-draft-_w', '#or3-draft-%', fragment(' '), fragment('\0'), fragment('a\nb')]) {
            expect(linkedDraft(hash)).toBeUndefined();
        }
    });

    it('matches the website character limit without truncating the question', () => {
        const text = '文'.repeat(2000);
        expect(linkedDraft(fragment(text))?.text).toBe(text);
        expect(linkedDraft(fragment('x'.repeat(2001)))).toBeUndefined();
    });
});
