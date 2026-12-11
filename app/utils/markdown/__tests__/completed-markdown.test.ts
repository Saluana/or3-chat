import type { Root } from 'mdast';
import type { Options } from 'remark-rehype';
import type { VFile } from 'vfile';
import { expect, it, vi } from 'vitest';
import { getCompletedMarkdown, getCompletedMarkdownTemplate } from '../completed-markdown';

vi.mock('remark-rehype', async importOriginal => {
    const actual = await importOriginal<typeof import('remark-rehype')>();
    return {
        ...actual,
        default(options: Options) {
            const transform = actual.default(options);
            return (tree: Root, file: VFile) => {
                const result = transform(tree, file);
                const paragraph = result.children[0];
                if (paragraph?.type === 'element') Object.assign(paragraph.properties, { className: 'first second' });
                return result;
            };
        },
    };
});

it('preserves string-valued HAST classes when applying markdown classes', () => {
    const entry = getCompletedMarkdown('A paragraph with existing classes.', {});
    const template = getCompletedMarkdownTemplate(entry, 'github-light', {});
    expect(template?.content.querySelector('p')?.getAttribute('class')).toBe('first second mb-2');
});
