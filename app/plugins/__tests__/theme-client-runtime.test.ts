import { computed, ref, watch } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThemePlugin } from '~/theme/_shared/types';

const state = vi.hoisted(() => ({
    remote: false,
    db: { name: 'a' }, generation: 0, owner: 'user', disabled: [] as string[],
    // undefined: the signed-in session derived from owner and db below.
    session: undefined as null | { session: null; appAccessAllowed: boolean } | undefined,
    change: (_event: { oldWorkspaceId: string; newWorkspaceId: string }) => {}, ready: async () => {}, cleanup: () => {},
    workspaceListeners: new Set<(event: { oldWorkspaceId: string; newWorkspaceId: string; generation: number }) => void>(),
    palette: vi.fn(),
    config: {} as Record<string, unknown>,
    selectedTheme: { value: null as string | null },
    isLoaded: vi.fn(() => true),
    ensureLoaded: vi.fn(async () => {}),
    save: vi.fn(async () => {}),
    ensureTheme: vi.fn(async (_name: string) => true),
    stage: vi.fn(async (_entry: { name: string }) => {}),
    activate: vi.fn(), deactivate: vi.fn(), icons: vi.fn(), header: vi.fn(),
    prefetch: vi.fn(async () => {}),
    composer: {}, core: {},
    entries: ['blank', 'retro', 'carbon'].map(name => ({
        name, dirName: name, isDefault: name === 'blank', stylesheets: [],
    })),
}));
vi.mock('#imports', () => ({
    defineNuxtPlugin: (fn: unknown) => fn,
    useHead: vi.fn(),
    useAppConfig: () => state.config,
    useRuntimeConfig: () => ({
        public: { branding: { disabledThemes: state.disabled }, authProvider: state.remote ? 'mac-remote' : undefined }, app: { buildId: 'test' },
    }),
    useColorMode: () => ({ unknown: false }),
    onNuxtReady: (fn: typeof state.ready) => { state.ready = fn; },
}));
vi.mock('h3', () => ({ appendResponseHeader: state.header }));
vi.mock('~/db/client', () => ({
    getDb: () => state.db,
    getWorkspaceGeneration: () => state.generation,
    subscribeActiveWorkspaceDb: (fn: (event: { oldWorkspaceId: string; newWorkspaceId: string; generation: number }) => void) => {
        state.workspaceListeners.add(fn);
        state.change = (event) => {
            for (const listener of [...state.workspaceListeners]) listener({ ...event, generation: state.generation });
        };
        return () => state.workspaceListeners.delete(fn);
    },
}));
vi.mock('~/composables/useThemeSelection', () => ({
    useThemeSelection: () => ({
        isLoaded: state.isLoaded, selectedTheme: state.selectedTheme, ensureLoaded: state.ensureLoaded, setSelectedTheme: state.save,
    }),
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { get value() {
        if (state.session !== undefined) return state.session;
        return { appAccessAllowed: true, workspaceTemplatesEnabled: true,
            session: { authenticated: true, user: { id: state.owner }, workspace: { id: state.db.name } } };
    } } }),
}));
vi.mock('~/utils/boot-session', () => ({ deferPostPaintBootTask: () => false }));
vi.mock('~/core/theme/useUserThemeOverrides', () => ({
    useUserThemeOverrides: () => ({ setWorkspacePalette: state.palette }),
}));
vi.mock('~/core/theme/backgrounds', () => ({ revokeBackgroundBlobs: vi.fn() }));
vi.mock('~/theme/_shared/theme-manifest', () => ({
    loadThemeManifest: async () => ({ entries: state.entries, errors: [] }),
    prewarmThemeStylesheets: state.stage,
    activateThemeStylesheets: state.activate,
    deactivateThemeStylesheets: state.deactivate,
    unloadThemeStylesheets: vi.fn(),
}));
vi.mock('~/theme/_shared/theme-runtime-registry', () => ({
    createThemeRuntimeRegistry: () => ({
        themes: new Map(state.entries.map(entry => [entry.name, {
            ...entry, cssVariables: '--font-sans: Test, sans-serif; --font-display: "Press Start 2P", sans-serif; --font-heading: "Press Start 2P";',
            backgrounds: { sidebar: { image: '/light.webp' }, dark: { sidebar: { image: '/dark.webp' } } },
        }])),
        appConfigOverrides: new Map([['retro', { badge: 'retro' }], ['blank', { icon: {} }]]),
        ensureThemeLoaded: state.ensureTheme,
        loadTheme: async (name: string) => ({
            name, cssVariables: '--font-sans: Test, sans-serif; --font-display: "Press Start 2P", sans-serif; --font-heading: "Press Start 2P";',
            backgrounds: { sidebar: { image: '/light.webp' }, dark: { sidebar: { image: '/dark.webp' } } },
        }),
        removeTheme: vi.fn(), clearCompiledThemes: vi.fn(),
    }),
}));
vi.mock('~/theme/_shared/theme-components-registry', () => ({
    CORE_APP_COMPONENT_DEFAULTS: { 'chat-input': state.core },
    createThemeComponentMap: (name: string) => ({ 'chat-input': name === 'retro' ? state.composer : state.core }),
}));
vi.mock('~/utils/sidebar/prefetch-view', () => ({ prefetchNavigationView: state.prefetch }));
vi.mock('~/theme/_shared/icon-registry', () => ({
    iconRegistry: { setActiveTheme: state.icons },
    IconRegistry: class { setActiveTheme = state.icons; hydrationState = vi.fn(); },
}));
vi.mock('~/theme/_shared/theme-behavior', () => ({
    sourceThemeBehaviorModules: {},
    createThemeBehaviorHost: () => ({ activate: vi.fn(), deactivate: vi.fn() }),
}));

import client from '../90.theme.client';
import server from '../90.theme.server';

const root = document.documentElement;
const frames: FrameRequestCallback[] = [];
function paint() { frames.splice(0).forEach(fn => fn(0)); }
async function boot(rendered = 'blank') {
    root.setAttribute('data-theme', rendered);
    let api!: ThemePlugin;
    await client({
        hook: vi.fn(), payload: { data: { __or3ThemeAppConfigPatch: {} } },
        vueApp: { onUnmount: (fn: () => void) => { state.cleanup = fn; } },
        provide: (_key: string, value: ThemePlugin) => { api = value; },
    } as never);
    return api;
}

beforeEach(() => {
    vi.clearAllMocks();
    frames.length = 0;
    state.workspaceListeners.clear();
    state.db = { name: 'a' };
    state.generation = 0;
    state.owner = 'user';
    state.session = undefined;
    state.disabled = [];
    state.remote = false;
    state.config = {};
    state.selectedTheme.value = null;
    localStorage.clear();
    for (const key of ['or3_previous_default_theme', 'or3_active_theme']) {
        document.cookie = key + '=; Max-Age=0; path=/';
    }
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
});
afterEach(() => {
    state.cleanup();
    state.cleanup = () => {};
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.each([['', 'carbon'], ['blank', 'blank']])('starts remote chat with the saved theme unless markup already specifies %s', async (rendered, expected) => {
    state.remote = true;
    document.cookie = 'or3_active_theme=carbon; path=/';
    expect((await boot(rendered)).activeTheme.value).toBe(expected);
});

describe('following how another page looks', () => {
    it('shows its mode and theme without saving either, then goes back to its own', async () => {
        localStorage.setItem('theme', 'light');
        const api = await boot();
        await api.setActiveTheme('retro');
        state.save.mockClear();
        await api.follow!({ mode: 'dark', theme: 'carbon' });
        expect(root.classList.contains('dark')).toBe(true);
        expect(root.classList.contains('light')).toBe(false);
        expect(api.activeTheme.value).toBe('carbon');
        // One it doesn't have changes only the mode.
        await api.follow!({ mode: 'dark-high-contrast', theme: 'someone-elses' });
        expect(root.classList.contains('dark-high-contrast')).toBe(true);
        expect(api.activeTheme.value).toBe('retro');
        await api.follow!(null);
        expect(root.classList.contains('light')).toBe(true);
        expect(api.activeTheme.value).toBe('retro');
        expect(localStorage.getItem('theme')).toBe('light');
        expect(state.save).not.toHaveBeenCalled();
    });

    it('keeps following when its own saved theme arrives late, and returns to that one', async () => {
        const api = await boot();
        await api.follow!({ mode: 'dark', theme: 'carbon' });
        state.selectedTheme.value = 'retro';
        await state.ready();
        expect(api.activeTheme.value).toBe('carbon');
        await api.follow!(null);
        expect(api.activeTheme.value).toBe('retro');
    });

    it('ignores a mode it doesn’t know', async () => {
        const api = await boot();
        const before = root.className;
        await api.follow!({ mode: 'dark url(x)' });
        expect(root.className).toBe(before);
    });
});

describe('client theme activation', () => {
    it('supersedes A during CSS loading, reconciles B, and scopes subsequent saves to B', async () => {
        const api = await boot();
        const wait = Promise.withResolvers<void>();
        state.stage.mockReturnValueOnce(wait.promise);
        const pending = api.setActiveTheme('retro');
        await vi.waitFor(() => expect(state.stage).toHaveBeenCalledTimes(2));
        state.selectedTheme.value = 'carbon';
        state.db = { name: 'b' };
        state.generation++;
        state.change({ oldWorkspaceId: 'a', newWorkspaceId: 'b' });
        await vi.waitFor(() => expect(api.activeTheme.value).toBe('carbon'));
        wait.resolve();
        expect((await pending).status).toBe('superseded');
        expect(state.deactivate).toHaveBeenCalledWith('retro');
        expect(state.activate).not.toHaveBeenCalledWith('retro');
        expect(state.save).not.toHaveBeenCalled();
        await api.setActiveTheme('blank');
        expect(state.save).toHaveBeenCalledWith('blank', state.db);
        expect(localStorage.getItem('activeTheme')).toBeNull();
    });

    it('checks the auth owner after loading the module', async () => {
        const api = await boot();
        const pending = api.setActiveTheme('retro');
        state.owner = 'someone-else';
        expect((await pending).status).toBe('superseded');
        expect(state.save).not.toHaveBeenCalled();
    });

    const signedOut = { session: null, appAccessAllowed: false };

    it('restores the saved theme when an unresolved session settles as signed out', async () => {
        state.session = null;
        state.selectedTheme.value = 'carbon';
        const api = await boot();
        state.session = signedOut;
        await state.ready();
        expect(api.activeTheme.value).toBe('carbon');
    });

    it.each([
        ['signed out', signedOut],
        ['signed in', undefined],
    ])('keeps the startup restore in flight when an unresolved session settles as %s', async (_label, settled) => {
        state.session = null;
        state.selectedTheme.value = 'carbon';
        const api = await boot();
        const sheet = Promise.withResolvers<void>();
        state.stage.mockReturnValueOnce(sheet.promise);
        const restore = state.ready();
        await vi.waitFor(() => expect(state.stage).toHaveBeenCalledWith(expect.objectContaining({ name: 'carbon' })));
        state.session = settled;
        sheet.resolve();
        await restore;
        expect(api.activeTheme.value).toBe('carbon');
    });

    it('supersedes the startup restore when a resolved account changes', async () => {
        state.selectedTheme.value = 'carbon';
        const api = await boot();
        const sheet = Promise.withResolvers<void>();
        state.stage.mockReturnValueOnce(sheet.promise);
        const restore = state.ready();
        await vi.waitFor(() => expect(state.stage).toHaveBeenCalledWith(expect.objectContaining({ name: 'carbon' })));
        state.owner = 'someone-else';
        sheet.resolve();
        await restore;
        expect(api.activeTheme.value).toBe('blank');
        expect(state.activate).not.toHaveBeenCalledWith('carbon');
    });

    it('lets a user request win while startup KV and the custom composer are pending', async () => {
        const kv = Promise.withResolvers<void>();
        const composer = Promise.withResolvers<void>();
        state.ensureLoaded.mockReturnValueOnce(kv.promise);
        state.prefetch.mockReturnValueOnce(composer.promise);
        const api = await boot();
        state.selectedTheme.value = 'carbon';
        const pending = api.setActiveTheme('retro');
        kv.resolve();
        await state.ready();
        expect(api.activeTheme.value).toBe('blank');
        expect(state.prefetch).toHaveBeenCalledWith(state.composer);
        composer.resolve();
        expect(await pending).toMatchObject({ ok: true, status: 'applied', activeTheme: 'retro' });
        expect(state.ensureTheme).not.toHaveBeenCalledWith('carbon');
    });

    it('keeps the active theme on chunk or CSS failure and never persists a preview', async () => {
        const api = await boot('retro');
        state.ensureTheme.mockResolvedValueOnce(false);
        expect(await api.setActiveTheme('carbon')).toMatchObject({ status: 'failed', activeTheme: 'retro' });
        expect(state.ensureTheme).not.toHaveBeenCalledWith('blank');
        state.stage.mockRejectedValueOnce(new Error('CSS'));
        expect((await api.setActiveTheme('carbon')).status).toBe('failed');
        expect(state.deactivate).toHaveBeenCalledWith('carbon');
        expect(root.dataset.theme).toBe('retro');
        await api.setActiveTheme('carbon', undefined, false);
        expect(root.dataset.theme).toBe('carbon');
        expect(state.save).not.toHaveBeenCalled();
    });

    it('never persists a cold boot fallback', async () => {
        state.ensureTheme.mockResolvedValueOnce(false);
        const api = await boot('retro');
        expect(api.activeTheme.value).toBe('blank');
        expect(state.save).not.toHaveBeenCalled();
    });

    it('hydrates components, icons and config after CSS failure and still reconciles', async () => {
        state.stage.mockRejectedValueOnce(new Error('CSS'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const api = await boot('retro');
        expect(api.activeComponents.value['chat-input']).toBe(state.composer);
        expect(state.icons).toHaveBeenCalledWith('retro');
        expect(state.config.badge).toBe('retro');
        state.selectedTheme.value = 'carbon';
        await state.ready();
        expect(api.activeTheme.value).toBe('carbon');
    });

    it('does not interpret a failed KV read as permission to migrate', async () => {
        localStorage.setItem('previousDefaultTheme', 'retro');
        state.isLoaded.mockReturnValueOnce(false);
        await boot();
        await state.ready();
        expect(state.save).not.toHaveBeenCalled();
        expect(localStorage.getItem('previousDefaultTheme')).toBe('retro');
    });

    it('respects a migrated KV choice even without the legacy storage key', async () => {
        localStorage.setItem('previousDefaultTheme', 'retro');
        state.selectedTheme.value = 'carbon';
        const api = await boot();
        await state.ready();
        expect(api.activeTheme.value).toBe('carbon');
        expect(document.cookie).toContain('or3_active_theme=carbon');
    });

    it('persists a default migration even when SSR already selected the new default', async () => {
        localStorage.setItem('previousDefaultTheme', 'retro');
        state.selectedTheme.value = 'retro';
        await boot();
        await state.ready();
        expect(state.save).toHaveBeenCalledWith('blank', state.db);
        expect(document.cookie).toContain('or3_active_theme=blank');
    });

    it('does not mistake automatic startup migration for a pending manual workspace choice', async () => {
        localStorage.setItem('previousDefaultTheme', 'retro');
        state.selectedTheme.value = 'retro';
        const api = await boot();
        const intent = api.getUserIntentRevision!();
        api.beginTemplateResolution!('a');
        await state.ready();
        await api.setTemplateWorkspace!('a', 'carbon', () => true, state.palette, intent);
        expect(state.save).toHaveBeenCalledExactlyOnceWith('blank', state.db);
        expect(localStorage.getItem('activeTheme:a')).toBeNull();
        expect(api.activeTheme.value).toBe('carbon');
    });

    it('guards the two-frame transition freeze and completes visual commits with blocked storage', async () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
        const api = await boot();
        api.set('dark');
        expect(root.classList.contains('dark')).toBe(true);
        await api.setActiveTheme('retro');
        expect(state.config.badge).toBe('retro');
        paint();
        await api.setActiveTheme('carbon');
        paint();
        expect(root.hasAttribute('data-theme-switching')).toBe(true);
        paint();
        expect(root.hasAttribute('data-theme-switching')).toBe(false);
        expect((await api.setActiveTheme('carbon')).status).toBe('noop');
    });

    it('keeps manual base, installs delayed workspace palette, and never writes personal selection', async () => {
        const api = await boot();
        const response = Promise.withResolvers<unknown>();
        const fetch = vi.fn(() => response.promise);
        vi.stubGlobal('defineNuxtPlugin', (fn: unknown) => fn);
        vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
        vi.stubGlobal('useState', () => ref(0));
        vi.stubGlobal('computed', computed);
        vi.stubGlobal('watch', watch);
        vi.stubGlobal('$fetch', fetch);
        const { default: template } = await import('../94.workspace-template-appearance.client');
        const activate = vi.spyOn(api, 'setTemplateWorkspace');
        await template({ $theme: api, hook: (_name: string, start: () => void) => start() } as never);
        expect(fetch).toHaveBeenCalledOnce();
        await api.setActiveTheme('carbon');
        expect(state.save).not.toHaveBeenCalled();
        expect(document.cookie).not.toContain('or3_active_theme=carbon');
        const appearance = { base: 'retro', light: { primary: '#123456' }, dark: { primary: '#654321' } };
        response.resolve({ workspace: 'a', appearance });
        await vi.waitFor(() => expect(state.palette).toHaveBeenCalledWith('a', appearance));
        expect(activate).toHaveBeenCalled();
        expect(api.activeTheme.value).toBe('carbon');
        expect(localStorage.getItem('activeTheme:a')).toBe('carbon');
        expect(state.save).not.toHaveBeenCalled();
        expect(document.cookie).not.toContain('or3_active_theme=carbon');
    });

    it('persists a pending manual choice personally only after confirmed absence of a template', async () => {
        const api = await boot();
        const intent = api.getUserIntentRevision!();
        api.beginTemplateResolution!('a');
        await api.setActiveTheme('retro');
        expect(state.save).not.toHaveBeenCalled();
        await api.setTemplateWorkspace!(null, null, () => true, state.palette, intent);
        expect(state.save).toHaveBeenCalledExactlyOnceWith('retro', state.db);
        expect(localStorage.getItem('activeTheme:a')).toBeNull();
        expect(api.activeTheme.value).toBe('retro');
    });

    it('keeps a still-loading manual activation and commits the palette without superseding it', async () => {
        const api = await boot();
        const intent = api.getUserIntentRevision!();
        api.beginTemplateResolution!('a');
        const sheet = Promise.withResolvers<void>();
        state.stage.mockReturnValueOnce(sheet.promise);
        const manual = api.setActiveTheme('carbon');
        await api.setTemplateWorkspace!('a', 'retro', () => true, state.palette, intent);
        expect(state.palette).toHaveBeenCalledOnce();
        expect(state.save).not.toHaveBeenCalled();
        sheet.resolve();
        expect(await manual).toMatchObject({ status: 'applied', activeTheme: 'carbon' });
        expect(localStorage.getItem('activeTheme:a')).toBe('carbon');
        expect(state.save).not.toHaveBeenCalled();
    });

    it('discards an unclassified choice when the workspace owner changes', async () => {
        const api = await boot();
        api.beginTemplateResolution!('a');
        await api.setActiveTheme('retro');
        const intent = api.getUserIntentRevision!();
        const origin = state.generation;
        state.db = { name: 'b' };
        state.generation++;
        state.change({ oldWorkspaceId: 'a', newWorkspaceId: 'b' });
        await api.setTemplateWorkspace!('a', 'carbon', () => origin === state.generation, state.palette, intent);
        expect(state.palette).not.toHaveBeenCalled();
        expect(localStorage.getItem('activeTheme:a')).toBeNull();
        expect(state.save).not.toHaveBeenCalled();
    });

    it('clears template storage ownership even if leaving fails', async () => {
        const api = await boot();
        await api.setTemplateWorkspace!('a', 'retro', () => true);
        await api.setActiveTheme('carbon');
        expect(localStorage.getItem('activeTheme:a')).toBe('carbon');
        state.stage.mockRejectedValueOnce(new Error('CSS'));
        await api.setTemplateWorkspace!(null, null, () => true);
        await api.setActiveTheme('retro');
        expect(state.save).toHaveBeenCalledWith('retro', state.db);
    });

    it('starts the sheet before the module resolves and tolerates an early sheet failure', async () => {
        const api = await boot();
        const module = Promise.withResolvers<boolean>();
        state.ensureTheme.mockReturnValueOnce(module.promise);
        state.stage.mockRejectedValueOnce(new Error('early CSS failure'));
        const pending = api.setActiveTheme('retro');
        expect(state.ensureTheme).toHaveBeenCalledWith('retro');
        expect(state.stage).toHaveBeenCalledWith(expect.objectContaining({ name: 'retro' }));
        await new Promise(resolve => setTimeout(resolve, 0));
        module.resolve(true);
        expect(await pending).toMatchObject({ status: 'failed', reason: 'resources' });
        expect(api.activeTheme.value).toBe('blank');
    });

    it('caps the click wait for missing fonts and skips loaded faces', async () => {
        const api = await boot();
        const load = vi.fn(() => new Promise(() => {}));
        const check = (font: string) => font === '16px Test';
        const original = Object.getOwnPropertyDescriptor(document, 'fonts');
        Object.defineProperty(document, 'fonts', { configurable: true, value: { load, check } });
        vi.useFakeTimers();
        try {
            const pending = api.setActiveTheme('retro');
            await vi.advanceTimersByTimeAsync(149);
            expect(api.activeTheme.value).toBe('blank');
            expect(load).toHaveBeenCalledExactlyOnceWith('16px "Press Start 2P"');
            await vi.advanceTimersByTimeAsync(1);
            expect((await pending).status).toBe('applied');
        } finally {
            vi.useRealTimers();
            if (original) Object.defineProperty(document, 'fonts', original);
            else Reflect.deleteProperty(document, 'fonts');
        }
    });

    it('restores the default for disabled workspace preferences but rejects explicit clicks', async () => {
        state.disabled = ['retro'];
        const api = await boot('carbon');
        expect(await api.setActiveTheme('retro')).toMatchObject({
            status: 'failed', reason: 'disabled', activeTheme: 'carbon',
        });
        state.selectedTheme.value = 'retro';
        state.db = { name: 'b' };
        state.generation++;
        state.change({ oldWorkspaceId: 'a', newWorkspaceId: 'b' });
        await vi.waitFor(() => expect(api.activeTheme.value).toBe('blank'));
        await api.setTemplateWorkspace!('b', 'carbon', () => true);
        expect(api.activeTheme.value).toBe('carbon');
        await api.setTemplateWorkspace!(null, null, () => true);
        expect(api.activeTheme.value).toBe('blank');
        expect(state.save).not.toHaveBeenCalled();
    });

    it('preserves the palette on transient failure and clears it on same-workspace removal', async () => {
        const api = await boot();
        const revision = ref(0);
        const appearance = { base: 'retro', light: {}, dark: {} };
        const fetch = vi.fn()
            .mockResolvedValueOnce({ workspace: 'a', appearance })
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ workspace: 'a', appearance: null });
        vi.stubGlobal('defineNuxtPlugin', (fn: unknown) => fn);
        vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
        vi.stubGlobal('useState', () => revision);
        vi.stubGlobal('computed', computed);
        vi.stubGlobal('watch', watch);
        vi.stubGlobal('$fetch', fetch);
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { default: template } = await import('../94.workspace-template-appearance.client');
        const activate = vi.spyOn(api, 'setTemplateWorkspace');
        await template({ $theme: api, hook: (_name: string, start: () => void) => start() } as never);
        await vi.waitFor(() => expect(state.palette).toHaveBeenCalledWith('a', appearance));
        revision.value++;
        await vi.waitFor(() => expect(warning).toHaveBeenCalled());
        expect(state.palette).toHaveBeenCalledOnce();
        expect(api.activeTheme.value).toBe('retro');
        revision.value++;
        await vi.waitFor(() => expect(state.palette).toHaveBeenLastCalledWith(undefined));
        expect(activate).toHaveBeenLastCalledWith(null, null, expect.any(Function), expect.any(Function), expect.any(Number));
        expect(api.activeTheme.value).toBe('blank');
    });

    it('prewarms both fonts, decodes the current scheme image and styles without activation', async () => {
        const api = await boot();
        const load = vi.fn(async () => []);
        const images: string[] = [];
        const decode = vi.fn(async () => {});
        vi.stubGlobal('Image', class { decode = decode; set src(value: string) { images.push(value); } });
        const original = Object.getOwnPropertyDescriptor(document, 'fonts');
        Object.defineProperty(document, 'fonts', { configurable: true, value: { load } });
        try {
            api.set('dark');
            await api.prewarmTheme!('retro');
            await api.prewarmTheme!('retro');
            expect(decode).toHaveBeenCalledOnce();
            expect(load).toHaveBeenCalledTimes(2);
            expect(load).toHaveBeenCalledWith('16px "Press Start 2P"');
            expect(load).toHaveBeenCalledWith('16px Test');
            expect(images).toEqual(['/dark.webp']);
            expect(state.stage).toHaveBeenCalledWith(expect.objectContaining({ name: 'retro' }));
            expect(state.activate).not.toHaveBeenCalledWith('retro');
        } finally {
            if (original) Object.defineProperty(document, 'fonts', original);
            else Reflect.deleteProperty(document, 'fonts');
        }
    });
});

describe('server theme selection', () => {
    it.each([true, false])('skips disabled themes and omits icon-only patches (migration %s)', async migrate => {
        state.disabled = ['retro'];
        const cookie = 'or3_active_theme=retro' + (migrate ? '; or3_previous_default_theme=retro' : '');
        const payload = { data: {} };
        await server({ payload, provide: vi.fn(), ssrContext: { event: { node: { req: { headers: { cookie } } } } } } as never);
        expect(state.ensureTheme).not.toHaveBeenCalledWith('retro');
        expect(payload.data).not.toHaveProperty('__or3ThemeAppConfigPatch');
        if (migrate) expect(payload.data).toHaveProperty('__or3ThemeMigratedFrom', 'retro');
        if (migrate) expect(state.header).toHaveBeenCalledWith(expect.anything(), 'set-cookie',
            expect.stringContaining('or3_active_theme=blank'));
    });
});
