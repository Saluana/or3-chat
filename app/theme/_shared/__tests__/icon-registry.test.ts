import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { IconRegistry } from '../icon-registry';
import { DEFAULT_ICONS } from '~/config/icon-tokens';
import cyberpunkIcons from '../../cyberpunk/icons.config';
import carbon from '@iconify-json/carbon/icons.json';
import pixelarticons from '@iconify-json/pixelarticons/icons.json';

describe('IconRegistry', () => {
    let registry: IconRegistry;

    beforeEach(() => {
        registry = new IconRegistry(DEFAULT_ICONS);
    });

    it('uses available bundled Carbon and Pixelarticons glyphs in built-in maps', () => {
        const collections: Record<string, { icons: Record<string, unknown>; aliases?: Record<string, unknown> }> = {
            carbon,
            pixelarticons,
        };
        const missing = [...Object.values(DEFAULT_ICONS), ...Object.values(cyberpunkIcons)].filter((value) => {
            const [prefix, name] = value.split(':');
            const collection = prefix && collections[prefix];
            return collection && name && !collection.icons[name] && !collection.aliases?.[name];
        });
        expect(missing).toEqual([]);
    });

    it('resolves default icons correctly', () => {
        const icon = registry.resolve('ui.trash');
        expect(icon).toBe(DEFAULT_ICONS['ui.trash']);
    });

    it('falls back to default if theme override is missing', () => {
        registry.registerTheme('custom-theme', {
            'ui.edit': 'custom:edit-icon',
        });
        registry.setActiveTheme('custom-theme');

        // 'ui.trash' is not in the custom theme, should fallback
        const icon = registry.resolve('ui.trash');
        expect(icon).toBe(DEFAULT_ICONS['ui.trash']);
    });

    it('allows resolving for a specific theme ignoring active theme', () => {
        registry.registerTheme('theme-a', { 'ui.trash': 'theme-a:trash' });
        registry.registerTheme('theme-b', { 'ui.trash': 'theme-b:trash' });
        registry.setActiveTheme('theme-a');

        const iconA = registry.resolve('ui.trash');
        const iconB = registry.resolve('ui.trash', 'theme-b');

        expect(iconA).toBe('theme-a:trash');
        expect(iconB).toBe('theme-b:trash');
    });

    it('returns fallback icon for unknown tokens', () => {
        // @ts-ignore - Testing invalid token
        const icon = registry.resolve('invalid.token');
        expect(icon).toBe('pixelarticons:alert');
    });

    it('is reactive when a theme is registered after initial resolution', () => {
        const { computed } = require('vue');
        registry.setActiveTheme('late-theme');

        const icon = computed(() => registry.resolve('ui.trash'));

        // Initially falls back to default because 'late-theme' is not registered
        expect(icon.value).toBe(DEFAULT_ICONS['ui.trash']);

        // Register the theme
        registry.registerTheme('late-theme', {
            'ui.trash': 'late:trash-icon',
        });

        // Should update
        expect(icon.value).toBe('late:trash-icon');
    });

    it('hydrates state correctly', () => {
        const state = {
            themes: {
                'hydrated-theme': { 'ui.trash': 'hydrated:trash' },
            },
            activeTheme: 'hydrated-theme',
        };

        registry.hydrate(state);

        expect(registry.resolve('ui.trash')).toBe('hydrated:trash');
    });

    it('keeps concurrent request registries isolated', () => {
        const requestA = new IconRegistry(DEFAULT_ICONS);
        const requestB = new IconRegistry(DEFAULT_ICONS);
        requestA.registerTheme('a', { 'ui.trash': 'a:trash' });
        requestB.registerTheme('b', { 'ui.trash': 'b:trash' });
        requestA.setActiveTheme('a');
        requestB.setActiveTheme('b');

        expect(requestA.resolve('ui.trash')).toBe('a:trash');
        expect(requestB.resolve('ui.trash')).toBe('b:trash');
        expect(requestA.state).not.toEqual(requestB.state);
    });
});

it('restores every manifest icon before hydration and preserves late custom themes', async () => {
    const { createThemeRuntimeRegistry } = await import('../theme-runtime-registry');
    const entry = {
        name: 'cyberpunk', dirName: 'cyberpunk', isDefault: true, stylesheets: [],
        hasCssSelectorStyles: false,
        loader: () => import('../../cyberpunk/theme'),
        iconsLoader: () => import('../../cyberpunk/icons.config'),
    };
    const server = new IconRegistry();
    const client = new IconRegistry();
    const load = (icons: IconRegistry) => createThemeRuntimeRegistry(
        new Map([[entry.name, entry]]), entry.name, icons,
    ).ensureThemeLoaded(entry.name);
    expect(await load(server)).toBe(true);
    server.setActiveTheme(entry.name);
    const payload = server.hydrationState([entry]);
    expect(payload).toEqual({ activeTheme: entry.name, themes: {} });
    client.hydrate(payload);
    expect(await load(client)).toBe(true);
    expect(client.state).toEqual(server.state);
    for (const token of Object.keys(DEFAULT_ICONS) as Array<keyof typeof DEFAULT_ICONS>) {
        expect(client.resolve(token)).toBe(server.resolve(token));
    }
    const app = (icons: IconRegistry) => createSSRApp({
        render: () => h('div', Object.values(icons.state.themes[entry.name] ?? {}).join(' ')),
    });
    const host = document.createElement('div');
    host.innerHTML = await renderToString(app(server));
    expect(host.textContent).toContain(cyberpunkIcons['ui.edit']);
    const node = host.firstChild;
    const hydrated = app(client);
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    try {
        hydrated.mount(host);
        expect(host.firstChild).toBe(node);
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
    } finally {
        hydrated.unmount();
        warn.mockRestore();
        error.mockRestore();
    }
    server.registerTheme('custom', { 'ui.edit': 'custom:edit' });
    server.setActiveTheme('custom');
    expect(server.hydrationState([entry])).toEqual(server.state);
});
