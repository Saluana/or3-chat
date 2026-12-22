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
