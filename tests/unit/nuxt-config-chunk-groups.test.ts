// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { runWithNuxtContext } from '@nuxt/kit';
import type { Nuxt, NuxtHooks } from '@nuxt/schema';
import { rolldown, type CodeSplittingOptions, type OutputChunk } from 'rolldown';
import type { Plugin, UserConfig } from 'vite';
import { expect, it } from 'vitest';

(globalThis as Record<string, unknown>).defineNuxtConfig = (config: Record<string, unknown>) => config;

async function clientChunkGroups(): Promise<CodeSplittingOptions> {
    const { default: nuxtConfig } = await import('../../nuxt.config');
    const vite: UserConfig = { build: { rolldownOptions: { output: { codeSplitting: { groups: [] } } } } };
    const extend = nuxtConfig.hooks?.['vite:extendConfig'] as NuxtHooks['vite:extendConfig'];
    await runWithNuxtContext({ options: { nitro: { runtimeConfig: { secrets: { tokenFile: '' } } } } } as Nuxt,
        () => extend(vite, { isClient: true, isServer: false }));
    const output = vite.build?.rolldownOptions?.output;
    if (!output || Array.isArray(output) || typeof output.codeSplitting !== 'object') throw new Error('No client code splitting');
    return output.codeSplitting as CodeSplittingOptions;
}

// A miniature app: the sign-in page and the chat shell share UI modules.
const modules: Record<string, string> = {
    'app/entry.js': `import './core/runtime.js';
        export const themes = [() => import('./theme/blank/theme.ts'), () => import('./theme/retro/theme.ts')];
        export const authUi = () => import('../node_modules/or3-provider-basic-auth/SidebarAuthButtonBasic.client.vue.js');
        export const routes = { welcome: () => import('./pages/welcome.vue.js'), chat: () => import('./pages/chat.vue.js') };`,
    'app/core/runtime.js': 'export const runtime = 1;',
    'app/pages/welcome.vue.js': `import shell from '../components/lock-page/LockPageShell.vue.js';
        import { button } from '../ui/Button.js';
        export default [shell, button, () => import('../../node_modules/or3-provider-basic-auth/BasicAuthLockPage.client.vue.js')];`,
    'app/components/lock-page/LockPageShell.vue.js': `import { alert } from '../../ui/Alert.js'; export default [alert];`,
    'node_modules/or3-provider-basic-auth/BasicAuthLockPage.client.vue.js': `import { button } from '../../app/ui/Button.js';
        import { input } from '../../app/ui/Input.js'; export default [button, input];`,
    'node_modules/or3-provider-basic-auth/SidebarAuthButtonBasic.client.vue.js': `import { button } from '../../app/ui/Button.js';
        export default [button];`,
    'app/pages/chat.vue.js': `import shell from '../components/PageShell.vue.js'; export default shell;`,
    'app/components/PageShell.vue.js': `import { button } from '../ui/Button.js'; import { alert } from '../ui/Alert.js';
        import { actions } from '../theme/_shared/chat-empty-state.ts';
        import { input } from '../ui/Input.js'; import { sidebar } from './Sidebar.js'; export default [button, alert, input, sidebar, actions];`,
    'app/theme/blank/theme.ts': `import { defineTheme } from '../_shared/define-theme.ts'; export default defineTheme('blank');`,
    'app/theme/retro/theme.ts': `import { defineTheme } from '../_shared/define-theme.ts'; export default defineTheme('retro');`,
    'app/theme/_shared/define-theme.ts': `import { actions } from './chat-empty-state.ts'; export const defineTheme = name => ({ name, actions });`,
    'app/theme/_shared/chat-empty-state.ts': 'export const actions = ["start-chat"];',
    'app/components/Sidebar.js': `export const sidebar = ${JSON.stringify('s'.repeat(20_000))};`,
    'app/ui/Button.js': 'export const button = "button";',
    'app/ui/Alert.js': 'export const alert = "alert";',
    'app/ui/Input.js': 'export const input = "input";',
};

it('keeps the sign-in page and provider lock page out of the chat shell chunks', async () => {
    const groups = await clientChunkGroups();
    const root = mkdtempSync(resolve(tmpdir(), 'or3-chunk-groups-'));
    try {
        for (const [path, source] of Object.entries(modules)) {
            mkdirSync(dirname(resolve(root, path)), { recursive: true });
            writeFileSync(resolve(root, path), source);
        }
        const bundle = await rolldown({ input: resolve(root, 'app/entry.js'), logLevel: 'silent' });
        const { output } = await bundle.generate({ format: 'es', strictExecutionOrder: true, codeSplitting: groups });
        const chunks = output.filter((item): item is OutputChunk => item.type === 'chunk');
        const owner = (module: string) => chunks.find(chunk => chunk.moduleIds.some(id => id.endsWith(module)))!;
        const staticClosure = (chunk: OutputChunk, seen = new Set<string>()): Set<string> => {
            if (seen.has(chunk.fileName)) return seen;
            seen.add(chunk.fileName);
            for (const name of chunk.imports) staticClosure(chunks.find(item => item.fileName === name)!, seen);
            return seen;
        };
        const shellChunks = new Set(chunks.filter(chunk => chunk.name === 'chat-shell').map(chunk => chunk.fileName));
        expect(shellChunks.size).toBeGreaterThan(0);
        expect(owner('PageShell.vue.js').name).toBe('chat-shell');
        for (const page of ['welcome.vue.js', 'BasicAuthLockPage.client.vue.js', 'blank/theme.ts', 'retro/theme.ts']) {
            const reached = [...staticClosure(owner(page))];
            expect(reached.filter(file => shellChunks.has(file)), page).toEqual([]);
        }
        expect(staticClosure(owner('retro/theme.ts')).has(owner('blank/theme.ts').fileName)).toBe(false);
        // The shell reuses the shared modules from the sign-in chunk.
        expect(owner('Button.js').name).toBe('lock-page');
        // The provider's startup import of its sidebar button arrives with that
        // chunk instead of a serial request of its own.
        expect(owner('SidebarAuthButtonBasic.client.vue.js').name).toBe('lock-page');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it('drops empty stylesheet waits before Vite computes dynamic import dependencies', async () => {
    const { default: nuxtConfig } = await import('../../nuxt.config');
    const plugin = (nuxtConfig.vite?.plugins as Plugin[]).find(item => item.name === 'or3:omit-empty-style-dependencies');
    const hook = plugin?.generateBundle;
    if (!hook || typeof hook === 'function') throw new Error('Expected an ordered generateBundle hook');
    expect(hook.order).toBe('pre');
    const importedCss = new Set(['blank.css', 'bytes.css', 'theme.css', 'external.css']);
    const importedAssets = new Set(['blank.css', 'image.!~{abc}~.png']);
    const bundle = {
        'entry.js': { type: 'chunk', viteMetadata: { importedCss, importedAssets } },
        'blank.css': { type: 'asset', source: '\n' },
        'bytes.css': { type: 'asset', source: new TextEncoder().encode(' ') },
        'theme.css': { type: 'asset', source: '.button { color: red }' },
    };
    await hook.handler.call({} as never, {} as never, bundle as never, false);
    expect([...importedCss]).toEqual(['theme.css', 'external.css']);
    expect([...importedAssets]).toEqual(['blank.css']);
});

it('preloads startup siblings and only the rendered manual page group', async () => {
    const { default: nuxtConfig } = await import('../../nuxt.config');
    const manifest: Parameters<NuxtHooks['build:manifest']>[0] = {
        entry: { file: 'entry.js', isEntry: true, name: 'entry', imports: ['a'] },
        a: { file: 'a.js', name: 'startup' },
        b: { file: 'b.js', name: 'startup' },
        signIn: { file: 'sign-in.js', name: 'lock-page' },
        shell: { file: 'chat.js', name: 'chat-shell', imports: ['a'] },
        sidebar: { file: 'sidebar.js', name: 'chat-shell', assets: ['ok.svg', 'bad.!~{abc}~.svg'] },
        'bad.!~{id}~': { file: 'key.svg' },
        badFile: { file: 'bad.!~{file}~.svg' },
    };
    await (nuxtConfig.hooks?.['build:manifest'] as NuxtHooks['build:manifest'])(manifest);
    expect(manifest.sidebar?.assets).toEqual(['ok.svg']);
    expect(manifest.badFile).toBeUndefined();
    expect(manifest['bad.!~{id}~']).toBeUndefined();
    expect(manifest.entry?.imports).toEqual(['a', 'b']);
    expect(manifest['pages/welcome.vue']?.file).toBe('sign-in.js');
    expect(manifest['components/PageShell.vue']?.imports).toEqual(['a', 'sidebar']);
});

it('keeps initial and shell code in few chunks', async () => {
    const { groups = [] } = await clientChunkGroups();
    const byName = (name: string) => groups.find(group => group.name === name);
    // Pre-minification sizes: a few large requests beat many serial small ones.
    expect(byName('startup')?.maxSize).toBeGreaterThanOrEqual(2_000_000);
    expect(byName('chat-shell')?.maxSize).toBeGreaterThanOrEqual(2_000_000);
});

it('groups the chat route and bottom nav without making idle tab styles load workspace CSS', async () => {
    const { groups = [] } = await clientChunkGroups();
    const matches = (name: string, id: string) => {
        const test = groups.find(group => group.name === name)?.test;
        if (typeof test !== 'function') throw new Error(`Missing matcher for ${name}`);
        return test(id);
    };
    expect(matches('chat-shell', '/app/pages/chat/[[id]].vue')).toBe(true);
    expect(matches('chat-shell', '/app/components/sidebar/SideMobileBottomNav.vue')).toBe(true);
    expect(matches('workspace-styles', '/app/components/workspace-tabs/WorkspaceTabBar.vue?vue&type=style')).toBe(false);
    expect(matches('workspace-styles', '/app/components/sidebar/SidebarProjectsSection.vue?vue&type=style')).toBe(true);
});
