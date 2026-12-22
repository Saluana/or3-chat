import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createJiti } from 'jiti';
import { bundlesThemeSelectors, themeSelectorAssetPath } from '../app/theme/_shared/selector-stylesheet';
import type { GeneratedThemeMetadata } from '../app/theme/_shared/theme-manifest.generated';
import type { Plugin } from 'vite';

interface ThemeCssMapFile {
    byRel: Record<string, string>;
    byTheme: Record<string, string>;
}

/**
 * Keeps SSR-emitted theme stylesheet URLs identical to the client build.
 *
 * `theme-manifest.ts` imports `../**\/*.css?url` in both client and server
 * bundles. Because client and server CSS pipelines can compute different asset
 * hashes when fonts or PostCSS transforms differ, SSR can emit a hashed URL
 * that does not exist in `.output/public/_nuxt/`, causing a 404 FOUC flash and
 * layout shift on hydration.
 *
 * Nuxt runs the client build before the server build. Record each client-emitted
 * theme CSS URL during `generateBundle`, persist it into `.nuxt`, and intercept
 * matching `?url` loads in the server build before `vite:asset` runs.
 */
export function themeStylesheetSyncPlugin(options: {
    themeRoot: string;
    buildDir: string;
    buildAssetsDir?: string;
}): Plugin {
    const normalizedRoot = options.themeRoot.replaceAll('\\', '/').replace(/\/+$/, '');
    const assetsDir = (options.buildAssetsDir || '/_nuxt/').replace(/^\/+|\/+$/g, '');
    const mapPath = resolve(options.buildDir, 'or3-client-theme-css.json');
    const clientUrlByThemeRel = new Map<string, string>();
    const clientUrlByThemeName = new Map<string, string>();
    let loadedFromDisk = false;

    // Read after the compiler's buildStart writes this build's metadata.
    let selectors: Map<string, GeneratedThemeMetadata> | undefined;
    const selectorThemes = () => {
        if (!selectors) {
            const load = createJiti(import.meta.url, { moduleCache: false });
            const { GENERATED_THEME_METADATA } = load(resolve(normalizedRoot, '_shared/theme-manifest.generated.ts')) as {
                GENERATED_THEME_METADATA: GeneratedThemeMetadata[];
            };
            selectors = new Map(GENERATED_THEME_METADATA
                .filter(entry => entry.hasCssSelectorStyles)
                .map(entry => [entry.dirName, entry]));
        }
        return selectors;
    };

    const toPublicUrl = (fileName: string): string => {
        const clean = fileName.replace(/^\/+/, '');
        if (clean.startsWith('themes/')) return '/' + clean;
        if (clean.startsWith(`${assetsDir}/`)) return `/${clean}`;
        return `/${assetsDir}/${clean}`;
    };

    const toThemeRel = (rawPath: string): string | null => {
        const normalized = rawPath.replaceAll('\\', '/');
        if (normalized.startsWith(`${normalizedRoot}/`)) {
            return normalized.slice(normalizedRoot.length + 1);
        }
        const marker = '/app/theme/';
        const idx = normalized.lastIndexOf(marker);
        if (idx >= 0) return normalized.slice(idx + marker.length);
        const relMarker = 'theme/';
        if (normalized.startsWith(relMarker)) return normalized.slice(relMarker.length);
        return null;
    };

    const ensureDiskLoaded = () => {
        if (loadedFromDisk || clientUrlByThemeRel.size > 0 || clientUrlByThemeName.size > 0) return;
        loadedFromDisk = true;
        if (!existsSync(mapPath)) return;
        try {
            const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as ThemeCssMapFile;
            for (const [k, v] of Object.entries(parsed.byRel ?? {})) clientUrlByThemeRel.set(k, v);
            for (const [k, v] of Object.entries(parsed.byTheme ?? {})) clientUrlByThemeName.set(k, v);
        } catch {}
    };

    return {
        name: 'or3:theme-stylesheet-sync',
        enforce: 'pre',
        apply: 'build',
        transform(source, id) {
            if (this.environment?.config.consumer !== 'client') return;
            const rel = toThemeRel(id.split('?')[0]!);
            const theme = rel && /^([a-z][a-z0-9-]*)\/styles\.css$/.exec(rel)?.[1];
            if (!theme || id.endsWith('?url')) return;
            const entry = selectorThemes().get(theme);
            if (!entry || !bundlesThemeSelectors(entry)) return;
            const file = resolve(options.buildDir, 'theme-css', entry.name + '.css');
            return { code: readFileSync(file, 'utf8') + '\n' + source, map: null };
        },
        generateBundle(_outputOptions, bundle) {
            if (this.environment?.config.consumer !== 'client') return;
            for (const item of Object.values(bundle)) {
                if (item.type !== 'asset' || !item.fileName.endsWith('.css')) continue;
                const publicUrl = toPublicUrl(item.fileName);
                const candidates = [
                    ...(item.originalFileNames ?? []),
                    ...(item.names ?? []),
                    ...(item.name ? [item.name] : []),
                ];
                let matched = false;
                for (const candidate of candidates) {
                    const rel = toThemeRel(candidate);
                    if (rel && !rel.startsWith('_shared/')) {
                        clientUrlByThemeRel.set(rel, publicUrl);
                        matched = true;
                    }
                }
                if (!matched && typeof item.source === 'string') {
                    const m = item.source.match(/html\[data-theme=['"]([a-z0-9-]+)['"]\]/);
                    if (m?.[1] && (item.name === 'styles.css' || /(?:^|\/)styles\.[^/]+\.css$/.test(item.fileName))) {
                        clientUrlByThemeName.set(m[1], publicUrl);
                    }
                }
            }
            // Keep selector-only themes available even without an authored sheet.
            const dir = resolve(options.buildDir, 'theme-css');
            for (const entry of selectorThemes().values()) {
                if (bundlesThemeSelectors(entry)) continue;
                const file = entry.name + '.css';
                this.emitFile({ type: 'asset', fileName: themeSelectorAssetPath(entry.name), source: readFileSync(resolve(dir, file)) });
            }
            const payload: ThemeCssMapFile = {
                byRel: Object.fromEntries(clientUrlByThemeRel),
                byTheme: Object.fromEntries(clientUrlByThemeName),
            };
            mkdirSync(dirname(mapPath), { recursive: true });
            writeFileSync(mapPath, JSON.stringify(payload, null, 2));
        },
        load(id) {
            if (this.environment?.config.consumer === 'client') return null;
            if (!id.endsWith('.css?url')) return null;
            const cleanPath = id.slice(0, -'?url'.length);
            const rel = toThemeRel(cleanPath);
            if (!rel || rel.startsWith('_shared/')) return null;
            ensureDiskLoaded();
            const exact = clientUrlByThemeRel.get(rel);
            if (exact) {
                return `export default ${JSON.stringify(exact)};`;
            }
            const themeDir = rel.split('/')[0];
            if (themeDir && rel === `${themeDir}/styles.css`) {
                const byTheme = clientUrlByThemeName.get(themeDir);
                if (byTheme) {
                    return `export default ${JSON.stringify(byTheme)};`;
                }
            }
            return null;
        },
    };
}
