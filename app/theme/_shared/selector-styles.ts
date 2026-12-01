/** Build the style-only part of a theme's cssSelectors from ordinary CSS properties. */
export function selectorStyles<T extends Record<string, Record<string, string>>>(rules: T) {
    return Object.fromEntries(
        Object.entries(rules).map(([selector, style]) => [selector, { style }])
    ) as { [Selector in keyof T]: { style: T[Selector] } };
}
