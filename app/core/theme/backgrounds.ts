import { ref } from 'vue';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
/**
 * @module app/core/theme/backgrounds
 *
 * Purpose:
 * Applies theme background layers (images, colors, gradients) to the DOM
 * via CSS custom properties. Handles blob URL lifecycle (creation and
 * revocation) for locally stored file-backed backgrounds.
 *
 * Responsibilities:
 * - Resolve `internal-file://` tokens to blob URLs via the Dexie file store
 * - Cache resolved blob URLs globally to avoid repeated blob creation
 * - Apply background image, opacity, size, repeat, and color CSS variables
 * - Apply header and bottom-nav gradient overlays
 * - Revoke all cached blob URLs on cleanup (HMR, theme switch)
 *
 * Constraints:
 * - Client-only (guards via `isBrowserWithDocument()`)
 * - Blob URL cache is global (survives component re-mounts, cleared on HMR)
 * - Background layers follow the `ThemeBackgroundLayer` type from the theme DSL
 * - Default size is `150px`; default repeat is `repeat`
 *
 * @see core/theme/apply-merged-theme for the orchestrator that calls this
 * @see docs/theme-backgrounds.md for the background system specification
 * @see theme/_shared/types for ThemeBackgrounds / ThemeBackgroundLayer types
 */
import type {
    ThemeBackgroundLayer,
    ThemeBackgrounds,
} from '../../theme/_shared/types';
import { getFileBlob } from '../../db/files';
import { getDb } from '~/db/client';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import { captureImageOwner } from '~/utils/files/image-originals';
import { isBrowserWithDocument } from '../../utils/env';

export const backgroundInvalidationRevision = ref(0);
const CACHE_KEY = '__or3ThemeBackgroundTokenCache';
const DEFAULT_REPEAT = 'repeat';
const DEFAULT_SIZE = '150px';

type TokenCache = Map<string, string | Promise<string | null>>;
const imageProperties = ['--app-content-bg-1', '--app-content-bg-2', '--app-sidebar-bg-1',
    '--app-header-gradient', '--app-bottomnav-gradient'];

function revoke(url: string) {
    if (typeof document !== 'undefined') {
        // Revocation alone does not clear pixels already decoded by CSS.
        const style = document.documentElement.style;
        for (const key of imageProperties) {
            if (style.getPropertyValue(key).includes(url)) style.setProperty(key, 'none');
        }
    }
    URL.revokeObjectURL(url);
}

let release: (() => void) | undefined;
function bindBackgroundScope() {
    if (release || !isBrowserWithDocument()) return;
    const stopWorkspace = subscribePrivateCacheReset(revokeBackgroundBlobs);
    const stopFiles = subscribeFileInvalidation((db, hashes) => {
        if (db !== getDb()) return;
        for (const hash of hashes) invalidateBackgroundToken(hash);
    });
    release = () => { stopWorkspace(); stopFiles(); };
}
if (import.meta.hot) import.meta.hot.dispose(() => { release?.(); revokeBackgroundBlobs(); });

function getCache(): TokenCache {
    const g = globalThis as typeof globalThis & {
        [CACHE_KEY]?: TokenCache;
    };
    return g[CACHE_KEY] ??= new Map();
}

/**
 * Purpose:
 * Revoke all blob URLs created for resolved background tokens.
 *
 * Behavior:
 * - Calls `URL.revokeObjectURL()` for cached blob URLs
 * - Clears the global token cache
 *
 * Constraints:
 * - Client-only; safe to call during HMR disposal and theme resets
 */
export function revokeBackgroundBlobs() {
    const cache = getCache();
    for (const url of cache.values()) {
        if (typeof url === 'string' && url.startsWith('blob:')) {
            revoke(url);
        }
    }
    cache.clear();
    backgroundInvalidationRevision.value++;
}

/**
 * Purpose:
 * Invalidate a single cached background token by file hash.
 *
 * Behavior:
 * - Revokes the cached blob URL if present
 * - Removes the entry from the token cache
 */
export function invalidateBackgroundToken(hash: string) {
    const cache = getCache();
    const url = cache.get(hash);
    if (typeof url === 'string' && url.startsWith('blob:')) {
        revoke(url);
    }
    cache.delete(hash);
    backgroundInvalidationRevision.value++;
}

/**
 * Purpose:
 * Create a token resolver for theme background image references.
 *
 * Behavior:
 * - Passes through normal URLs
 * - Resolves `internal-file://<hash>` tokens to cached `blob:` URLs
 *
 * Constraints:
 * - Uses a global cache so repeated calls share blob URLs
 */
export function createThemeBackgroundTokenResolver() {
    const cache = getCache();
    return async (token: string): Promise<string | null> => {
        if (!token) return null;
        if (!token.startsWith('internal-file://')) {
            return token;
        }
        const hash = token.slice('internal-file://'.length);
        bindBackgroundScope();
        const owner = captureImageOwner();
        const cached = cache.get(hash);
        if (cached !== undefined) return cached;

        const pending = getFileBlob(hash).then(blob => {
            if (!blob || !owner.current() || cache.get(hash) !== pending) return null;
            const url = URL.createObjectURL(blob);
            cache.set(hash, url);
            return url;
        }).catch((error: unknown) => {
            if (import.meta.dev) {
                console.warn(
                    '[theme] Failed to resolve internal token',
                    token,
                    error
                );
            }
            return null;
        }).finally(() => {
            // A miss or failure can retry. Invalidation may already own a newer read.
            if (cache.get(hash) === pending) cache.delete(hash);
        });
        cache.set(hash, pending);
        return pending;
    };
}

function clampOpacity(value?: number): number {
    if (typeof value !== 'number' || Number.isNaN(value)) return 1;
    return Math.min(1, Math.max(0, value));
}

function normalizeRepeat(value?: string): string {
    const allowed = new Set(['repeat', 'no-repeat', 'repeat-x', 'repeat-y']);
    if (value && allowed.has(value)) return value;
    return DEFAULT_REPEAT;
}

function determineSize(
    layer: ThemeBackgroundLayer | undefined,
    fallback: string
): string {
    if (!layer) return fallback;
    return layer.size || layer.fit || fallback;
}

async function resolveLayer(
    cssVar: string,
    layer: ThemeBackgroundLayer | undefined,
    resolveToken: (token: string) => Promise<string | null>
): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const colorVar = getColorVar(cssVar);

    if (colorVar) {
        if (layer?.color && layer.color.trim().length > 0) {
            result[colorVar] = layer.color;
        } else {
            result[colorVar] = '';
        }
    }

    if (!layer?.image) {
        result[cssVar] = 'none';
        result[`${cssVar}-opacity`] = '1';
        result[`${cssVar}-repeat`] = DEFAULT_REPEAT;
        result[`${cssVar}-size`] = DEFAULT_SIZE;
        return result;
    }

    const url = await resolveToken(layer.image);
    result[cssVar] = url ? `url("${url}")` : 'none';
    result[`${cssVar}-opacity`] = String(clampOpacity(layer.opacity));
    result[`${cssVar}-repeat`] = normalizeRepeat(layer.repeat);
    result[`${cssVar}-size`] = determineSize(layer, DEFAULT_SIZE);
    return result;
}

async function resolveGradient(
    cssVar: string,
    layer: ThemeBackgroundLayer | undefined,
    resolveToken: (token: string) => Promise<string | null>
): Promise<Record<string, string>> {
    if (!layer || !layer.image) {
        return { [cssVar]: 'none' };
    }
    const url = await resolveToken(layer.image);
    return { [cssVar]: url ? `url("${url}")` : 'none' };
}

function getColorVar(cssVar: string): string | null {
    switch (cssVar) {
        case '--app-content-bg-1':
            return '--app-content-bg-1-color';
        case '--app-content-bg-2':
            return '--app-content-bg-2-color';
        case '--app-sidebar-bg-1':
            return '--app-sidebar-bg-color';
        default:
            return null;
    }
}

/**
 * Purpose:
 * Apply theme background layers (content/sidebar + gradients) to CSS variables.
 *
 * Behavior:
 * - Resolves layer image tokens using the provided resolver
 * - Writes CSS custom properties on `document.documentElement.style`
 *
 * Constraints:
 * - Client-only; no-ops if `document` is unavailable
 */
export async function applyThemeBackgrounds(
    backgrounds: ThemeBackgrounds | undefined,
    options: {
        resolveToken: (token: string) => Promise<string | null>;
        shouldCommit?: () => boolean;
    }
) {
    if (!isBrowserWithDocument()) return;
    const plans = await Promise.all([
        resolveLayer(
            '--app-content-bg-1',
            backgrounds?.content?.base,
            options.resolveToken
        ),
        resolveLayer(
            '--app-content-bg-2',
            backgrounds?.content?.overlay,
            options.resolveToken
        ),
        resolveLayer(
            '--app-sidebar-bg-1',
            backgrounds?.sidebar,
            options.resolveToken
        ),
        resolveGradient(
            '--app-header-gradient',
            backgrounds?.headerGradient,
            options.resolveToken
        ),
        resolveGradient(
            '--app-bottomnav-gradient',
            backgrounds?.bottomNavGradient,
            options.resolveToken
        ),
    ]);
    if (options.shouldCommit && !options.shouldCommit()) return;
    const style = document.documentElement.style;
    for (const plan of plans) {
        for (const [property, value] of Object.entries(plan)) {
            if (value) style.setProperty(property, value);
            else style.removeProperty(property);
        }
    }
}
