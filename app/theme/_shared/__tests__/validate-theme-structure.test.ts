// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { validateThemeDefinition } from '../validate-theme';
import type { ThemeDefinition } from '../types';

const colors = { primary: 'red', secondary: 'blue', surface: '#fff' };
const errors = (fields: Record<string, unknown>) =>
    validateThemeDefinition({ name: 'test', colors, ...fields } as ThemeDefinition).errors;

it('accepts CSS colors without a browser', () => {
    for (const primary of [
        'oklch(67% .15 240 / 80%)', 'oklab(.7 -.1 .2)', 'lab(60% -20 10)', 'lch(70% 10 1turn)',
        'hsl(120 70% 50%)', 'hsla(90, 50%, 20%, .4)', 'rgba(1,2,3,.5)', 'rgb(1 2 3)',
        '#123', '#1234', '#112233', '#11223344', 'currentColor', 'transparent', 'RebeccaPurple',
        'color-mix(in oklab, var(--other) 30%, white)',
    ]) expect(errors({ colors: { ...colors, primary } }), primary).toEqual([]);
});

it('rejects non-string colors and unsafe references', () => {
    for (const primary of [123, {}, null, 'red\n', 'var(--x, url(foo))', 'var(--x, expression(x))',
        'red;</style>', 'var(--x, red\n)', 'blue{}']) {
        expect(errors({ colors: { ...colors, primary } })).toContainEqual(
            expect.objectContaining({ code: 'THEME_005' }));
    }
});

it('rejects unsafe selectors and malformed lists', () => {
    for (const selector of ['', 'a, ', 'a,,b', '}body{', 'a;b', '@media', '</style>', '.x/*', 'a*/',
        '[x="a]', 'a:is(.x', 'a]', 'a([)]']) {
        expect(errors({ cssSelectors: { [selector]: { style: { color: 'red' } } } }), selector)
            .toContainEqual(expect.objectContaining({ code: 'THEME_033' }));
    }
    expect(errors({ cssSelectors: { 'a:is(.a, .b), [title="]"]': {} } })).toEqual([]);
});

it('rejects unsafe keys and legacy fonts in both modes', () => {
    const unsafe = { 'bad: token;': 'red' };
    for (const fields of [{ colors: { ...colors, ...unsafe } }, { colors: { ...colors, dark: unsafe } },
        { palette: unsafe }, { darkColors: unsafe }]) expect(errors(fields)).not.toEqual([]);
    for (const sans of ['a; color:red', 'url(foo)', '@import', '</style>', 'a\nb', 'a{}', '"open']) {
        expect(errors({ fonts: { sans, dark: { heading: sans } } })).toHaveLength(2);
    }
});

it('reports malformed font maps and tolerates a null selector entry', () => {
    for (const bad of [null, 'serif', ['serif']]) {
        for (const [path, fonts] of [['fonts', bad], ['fonts.dark', { dark: bad }]] as const) {
            expect(errors({ fonts }), `${path}: ${JSON.stringify(bad)}`).toEqual([
                expect.objectContaining({ code: 'THEME_034', message: `${path} must be an object` }),
            ]);
        }
    }
    expect(errors({ cssSelectors: { '.a': null } })).toEqual([]);
});

it('allows local background images and rejects external or unsafe URLs', () => {
    const imageErrors = (image: string) => errors({ backgrounds: { dark: { content: { base: { image } } } } });
    for (const image of ['/img.jpg', './assets/img.jpg', 'images/bg.png', 'internal-file://sha256:abc']) {
        expect(imageErrors(image)).toEqual([]);
    }
    for (const image of ['https://example.org/a', 'http://example.org/a', '//example.org', 'javascript:x',
        'data:x', 'blob:x', '/a"b', '/a(b)', '/a\nb', '/\\example.org']) expect(imageErrors(image)).not.toEqual([]);
});

it('accepts only theme assets among same-origin and file URLs', () => {
    const imageErrors = (image: string) => errors({ backgrounds: { content: { base: { image } } } });
    const origin = 'http://localhost:3000';
    vi.stubGlobal('location', { origin });
    try {
        for (const image of [
            `${origin}/_nuxt/theme/cyberpunk/assets/cyberpunk.webp`,
            `${origin}/sub/path/_nuxt/theme/my-theme/assets/nested/bg%20one.webp`,
            `${origin}/_nuxt/@fs/repo/app/theme/retro/assets/bg.webp`,
            'file:///repo/app/theme/retro/assets/bg.webp',
        ]) expect(imageErrors(image), image).toEqual([]);
        const asset = '_nuxt/theme/cyberpunk/assets';
        for (const image of [
            `https://example.org/${asset}/a.webp`,
            `http://localhost:30001/${asset}/a.webp`,
            `//localhost:3000/${asset}/a.webp`,
            `blob:${origin}/${asset}/a.webp`,
            `${origin}/a.webp`,
            `${origin}/api/private`,
            `${origin}/theme/cyberpunk/assets/a.webp`,
            `${origin}/_nuxt/theme/cyberpunk/styles/a.webp`,
            `${origin}/api?next=/${asset}/a.webp`,
            `${origin}//example.org/${asset}/a.webp`,
            `${origin}/${asset}/a.webp?x=1`,
            `${origin}/${asset}/../../../api`,
            `${origin}/${asset}/%2e%2e/%2E%2E/api`,
            `${origin}/${asset}/.%2e/api`,
            `${origin}/${asset}/..%2fapi`,
            `${origin}/app/theme/cyberpunk/assets/%2e%2e/api`,
            `file:///repo/${asset}/a.webp`,
            'file:///repo/app/theme/retro/assets/%2e%2e/secret',
            'file:///etc/passwd',
        ]) expect(imageErrors(image), image).not.toEqual([]);
    } finally {
        vi.unstubAllGlobals();
    }
});

it.each(['blank', 'carbon', 'cyberpunk', 'liquid-glass', 'material', 'retro'])(
    'validates %s without a DOM', async name => {
        const theme = await import(`../../${name}/theme.ts`);
        expect(validateThemeDefinition(theme.default).errors).toEqual([]);
    }
);
