/** The client build only merges selectors into the declared primary sheet. */
export function bundlesThemeSelectors(entry: {
    name: string;
    dirName: string;
    stylesheets: readonly string[];
}): boolean {
    return entry.name === entry.dirName && entry.stylesheets.some((sheet) => {
        const path = sheet.trim();
        return path === './styles.css' || path === 'styles.css' ||
            path === `~/theme/${entry.dirName}/styles.css`;
    });
}

/** Only standalone selectors required at runtime use this production URL. */
export function themeSelectorAssetPath(name: string): string {
    return `themes/selectors/${name}.css`;
}
