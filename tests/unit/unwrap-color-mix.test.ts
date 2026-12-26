import { expect, it } from 'vitest';
import { unwrapColorMix } from '../../plugins/vite-unwrap-color-mix';

it('keeps nested rules and quoted braces in cascade order after the fallback', () => {
    const fallback = '.a{color:red}';
    const rules = '.a{color:color-mix(in lab,red,blue)}@media print{.b{content:"}"}}';
    const other = '@supports (display:grid){.c{display:grid}}';
    const guard = '@supports (color:color-mix(in lab,red,red))';
    expect(unwrapColorMix('@layer x{' + fallback + guard + '{' + rules + '}' + other + '}'))
        .toBe('@layer x{' + fallback + rules + other + '}');
    const combined = guard + ' and (display:grid){.a{display:grid}}';
    expect(unwrapColorMix(combined)).toBe(combined);
});
