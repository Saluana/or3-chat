import { describe, expect, it } from 'vitest';
import {
    isIndexablePostType,
    normalizeScalarMetadata,
    tiptapToPlainText,
} from '../normalize';

describe('normalize', () => {
    it('excludes private plugin records even when their plugin is disabled', () => {
        expect(isIndexablePostType('or3:plugin-private:example:proposal')).toBe(false);
        expect(isIndexablePostType('or3:plugin-private:example:content')).toBe(false);
        expect(isIndexablePostType('example:project')).toBe(true);
    });
    it('extracts TipTap plain text with block boundaries', () => {
        const doc = {
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Hello' }],
                },
                {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'World' }],
                },
            ],
        };
        expect(tiptapToPlainText(doc)).toBe('Hello\nWorld');
        expect(tiptapToPlainText(JSON.stringify(doc))).toBe('Hello\nWorld');
    });

    it('keeps textless editor documents empty in object and serialized form', () => {
        for (const doc of [
            { type: 'doc' },
            { type: 'doc', content: [] },
            { type: 'doc', content: [{ type: 'paragraph' }] },
            { type: 'doc', content: [{ type: 'image', attrs: { src: 'local-image' } }] },
        ]) {
            expect(tiptapToPlainText(doc)).toBe('');
            expect(tiptapToPlainText(JSON.stringify(doc))).toBe('');
        }
    });

    it('preserves literal JSON and falls back to raw strings for malformed JSON', () => {
        expect(tiptapToPlainText('{"example":1}')).toBe('{"example":1}');
        expect(tiptapToPlainText('["example"]')).toBe('["example"]');
        expect(tiptapToPlainText('{not-json')).toBe('{not-json');
    });

    it('handles empty content', () => {
        expect(tiptapToPlainText('')).toBe('');
        expect(tiptapToPlainText(null)).toBe('');
    });

    it('indexes scalar metadata allowlist only', () => {
        expect(
            normalizeScalarMetadata(
                { completed: true, nested: { a: 1 }, ignored: 'x' },
                ['completed', 'nested.a']
            )
        ).toEqual(['completed:true', 'nested.a:1']);
    });

    it('excludes internal post types', () => {
        expect(isIndexablePostType('doc')).toBe(true);
        expect(isIndexablePostType('or3:document-revision')).toBe(false);
    });
});
