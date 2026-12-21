import { expect, it, vi } from 'vitest';
import { stripGlobalThemeStyles } from '../dev-theme-styles';

vi.mock('nitropack/runtime', () => ({ defineNitroPlugin: (plugin: unknown) => plugin }));

it('keeps the selected theme and scoped component CSS without injecting the whole theme catalog', () => {
    const active = '<link rel="stylesheet" href="/_nuxt/theme/blank/styles.css" data-theme-stylesheet="blank">';
    const component = '<link rel="stylesheet" href="/_nuxt/theme/blank/ChatInput.vue?vue&type=style&lang.css" crossorigin>';
    const global = '<link rel="stylesheet" href="/_nuxt/assets/css/main.css" crossorigin>';
    const collected = ['blank', 'retro'].flatMap(theme => ['', '?url'].map(query =>
        `<link rel="stylesheet" href="/_nuxt/theme/${theme}/styles.css${query}" crossorigin>`
    )).join('');
    expect(stripGlobalThemeStyles(active + collected + component + global)).toBe(active + component + global);
});
