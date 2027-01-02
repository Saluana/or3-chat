// Maintain one <style> element per theme for CSS vars
const THEME_STYLE_ID_PREFIX = 'or3-theme-vars-';
export function injectThemeVariables(themeName: string, css: string) {
    if (typeof document === 'undefined') {
        return;
    }
    const safeThemeName = themeName.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const id = THEME_STYLE_ID_PREFIX + safeThemeName;
    let style = document.getElementById(id) as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = THEME_STYLE_ID_PREFIX + safeThemeName;
        style.setAttribute('data-theme-style', safeThemeName);
        document.head.appendChild(style);
    }
    const nextCss = css.replace(/<\/style>/gi, '<\\/style>');
    if (style.textContent !== nextCss) {
        style.textContent = nextCss;
    }
}
