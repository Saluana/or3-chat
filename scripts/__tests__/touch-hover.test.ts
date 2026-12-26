import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import touchHover from '../../plugins/postcss-touch-hover.mjs';

async function compile(css: string, from = 'app/theme/test/styles.css') {
    return (await postcss([touchHover()]).process(css, { from })).css;
}

describe('touch styles', () => {
    it('preserves mouse hover and keyboard focus while releasing taps', async () => {
        const css = await compile('button:is(:hover, :focus-visible), button[aria-pressed=true] { color: red }');
        expect(css).toMatch(/@media \(hover: hover\)\s*\{\s*button:is\(:hover, :focus-visible\)/);
        expect(css).toMatch(/@media \(hover: none\)\s*\{\s*button:is\(:active, :focus-visible\), button\[aria-pressed=true\]/);
    });

    it('handles nested scoped styles without touching escaped class names', async () => {
        const css = await compile(String.raw`.toolbar { &:deep(.foo\:hover:hover) { color: blue } }`, 'app/components/Bar.vue');
        expect(css).toContain(String.raw`&:deep(.foo\:hover:active)`);
    });

    it('respects explicit device rules, active states and vendor CSS', async () => {
        const css = '@media (hover: hover) { button:hover { color: red } } button:active { color: blue }';
        expect(await compile(css)).toBe(css);
        const vendor = 'button:hover { color: blue }';
        expect(await compile(vendor, 'node_modules/pkg/app/styles.css')).toBe(vendor);
    });
});
