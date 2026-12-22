import type { CompiledTheme } from './types';
import { themeSelectorAssetPath } from './selector-stylesheet';

export interface ResolvedThemeStylesheet {
    source: string;
    href: string;
}

export interface ThemeHeadStyle {
    id: string;
    innerHTML: string;
    tagPriority: 'critical';
    'data-theme-style': string;
}

export interface ThemeHeadLink {
    key: string;
    rel: 'stylesheet';
    href: string;
    tagPriority?: 'critical';
    'data-theme-css'?: string;
    'data-theme-stylesheet'?: string;
}

export interface ThemeHeadInput {
    htmlAttrs: {
        'data-theme': string;
    };
    style: ThemeHeadStyle[];
    link: ThemeHeadLink[];
}

/**
 * Runtime selector-only stylesheets have a dedicated production directory so
 * Workbox can precache them without including obsolete name.css exports.
 */
export function themeCssHref(themeName: string, buildId?: string, dev = false): string {
    const href = dev ? `/themes/${themeName}.css` : '/' + themeSelectorAssetPath(themeName);
    return buildId ? `${href}?v=${encodeURIComponent(buildId)}` : href;
}

/**
 * Build the complete request-scoped head contribution for an SSR theme.
 *
 * This helper deliberately contains no Vue or Nuxt composable calls. Theme
 * loading may cross any number of async boundaries before the returned value is
 * assigned to the reactive head entry registered by the server plugin.
 */
export function buildThemeHead(
    themeName: string,
    theme: CompiledTheme,
    stylesheets: readonly ResolvedThemeStylesheet[] = [],
    buildId?: string,
    dev = false
): ThemeHeadInput {
    const style: ThemeHeadStyle[] = [];
    const link: ThemeHeadLink[] = [];

    if (theme.cssVariables) {
        style.push({
            id: `or3-theme-vars-${themeName}`,
            innerHTML: theme.cssVariables,
            tagPriority: 'critical',
            'data-theme-style': themeName,
        });
    }

    if (theme.hasStyleSelectors) {
        link.push({
            key: `or3-theme-css-${themeName}`,
            rel: 'stylesheet',
            href: themeCssHref(themeName, buildId, dev),
            tagPriority: 'critical',
            'data-theme-css': themeName,
        });
    }

    for (const stylesheet of stylesheets) {
        link.push({
            key: `or3-theme-extra-${themeName}-${stylesheet.source}`,
            rel: 'stylesheet',
            href: stylesheet.href,
            'data-theme-stylesheet': themeName,
        });
    }

    return {
        htmlAttrs: {
            'data-theme': themeName,
        },
        style,
        link,
    };
}
