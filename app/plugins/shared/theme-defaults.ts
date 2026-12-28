import { ref, shallowRef } from 'vue';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';
import { FALLBACK_THEME_NAME } from '~/theme/_shared/constants';
import { pickDefaultTheme } from '~/theme/_shared/default-theme';
import type { ThemeManifestResult } from '~/theme/_shared/theme-manifest';

// SSR and hydration must resolve the same default. Keep all collections
// per invocation so manifest updates never leak across requests.
export function resolveThemeDefaults(
    { entries, errors }: ThemeManifestResult,
    branding?: { defaultTheme?: unknown; disabledThemes?: unknown },
) {
    const themeManifest = new Map(entries.map(entry => [entry.name, entry]));
    const availableThemes = new Set(themeManifest.keys());
    const configured = branding?.defaultTheme;
    const configuredDefaultName = typeof configured === 'string' && configured !== 'system' ? configured : null;
    const { defaultTheme, warnings } = pickDefaultTheme({
        manifestNames: entries.map(entry => entry.name),
        manifestDefaultName: entries.find(entry => entry.isDefault)?.name ?? null,
        configuredDefaultName,
        fallbackThemeName: FALLBACK_THEME_NAME,
    });
    const disabledThemes = new Set<string>(
        Array.isArray(branding?.disabledThemes) ? branding.disabledThemes.filter(Boolean) : []
    );

    if (import.meta.dev) {
        if (!entries.length) {
            console.warn(`[theme] No theme definitions discovered. Falling back to "${FALLBACK_THEME_NAME}".`);
        }
        if (configuredDefaultName && !availableThemes.has(configuredDefaultName.toLowerCase())) {
            console.warn(`[theme] Default theme "${configuredDefaultName}" not found. Falling back to "${defaultTheme}".`);
        }
        for (const warning of warnings) console.warn(warning);
        if (errors.length) console.warn('[theme] Manifest contained load errors.', errors);
    }

    return { themeManifest, availableThemes, disabledThemes, defaultTheme };
}

export const ACTIVE_THEME_COOKIE = 'or3_active_theme';
export const PREVIOUS_DEFAULT_COOKIE = 'or3_previous_default_theme';

/** One request or client app owns these refs, including its resolver revision. */
export function createThemeState(initial: string) {
    return {
        activeTheme: ref(initial),
        activeComponents: shallowRef({ ...CORE_APP_COMPONENT_DEFAULTS }),
        resolversVersion: ref(0),
    };
}
