import { ACTIVE_THEME_COOKIE, resolveThemeDefaults } from '~/plugins/shared/theme-defaults';
import { generateThemeCssVariables } from '~/theme/_shared/generate-css-variables';
import { injectThemeVariables } from '~/theme/_shared/inject-theme-variables';
import { readCookie, sanitizeThemeName } from '~/theme/_shared/theme-core';
import { loadThemeManifest } from '~/theme/_shared/theme-manifest';

export async function applyGateTheme(branding: Parameters<typeof resolveThemeDefaults>[1], pending: () => boolean) {
    const { availableThemes, disabledThemes, defaultTheme, themeManifest } =
        resolveThemeDefaults(await loadThemeManifest(), branding);
    let saved: string | null = null;
    try { saved = sanitizeThemeName(readCookie(document.cookie, ACTIVE_THEME_COOKIE), availableThemes); }
    catch { /* Storage may be blocked. */ }
    const name = saved && !disabledThemes.has(saved) ? saved : defaultTheme;
    const entry = themeManifest.get(name);
    if (!entry || !pending()) return;
    const theme = await entry.loader();
    if (!pending()) return;
    injectThemeVariables(name, generateThemeCssVariables(theme.default));
    document.documentElement.dataset.theme = name;
}
