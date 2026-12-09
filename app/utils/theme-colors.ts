export function isValidHex(v: string) {
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(
        v
    );
}

export function expandHex(color: string): string {
    if (color.length === 4 || color.length === 5) {
        return '#' + Array.from(color.slice(1), digit => digit + digit).join('').toLowerCase();
    }
    return color.toLowerCase();
}

export function hexToRgb(color: string): [number, number, number] {
    if (!isValidHex(color)) return [0, 0, 0];
    const rgb = expandHex(color);
    return [1, 3, 5].map(offset => parseInt(rgb.slice(offset, offset + 2), 16)) as [number, number, number];
}

function relativeLuminance(color: string) {
    const channels = hexToRgb(color).map(channel => channel / 255);
    return channels
        .map((channel) =>
            channel <= 0.04045
                ? channel / 12.92
                : ((channel + 0.055) / 1.055) ** 2.4
        )
        .reduce(
            (total, channel, index) =>
                total + channel * [0.2126, 0.7152, 0.0722][index]!,
            0
        );
}

export function contrastRatio(foreground: string, background: string) {
    const a = relativeLuminance(foreground);
    const b = relativeLuminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function contrastingTextColor(color: string): '#000000' | '#ffffff' {
    return relativeLuminance(color) > 0.179 ? '#000000' : '#ffffff';
}

/**
 * Resolves a color custom property to `#rrggbb` (or `#rrggbbaa` when
 * translucent) in the browser. Theme tokens may be authored as
 * `color-mix(...)` or `var(...)`, which `getPropertyValue` returns
 * unresolved; a probe element lets the engine resolve the reference and a
 * 1x1 canvas converts any color space it returns to sRGB bytes.
 */
export function resolveCssColorVariable(
    cssVar: string,
    root: HTMLElement = document.documentElement
): string {
    const probe = document.createElement('span');
    probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:var(${cssVar})`;
    root.appendChild(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();

    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!resolved || !context) return '';
    context.fillStyle = resolved;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 255] = context.getImageData(0, 0, 1, 1).data;
    const hex = (value: number) => value.toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}${a === 255 ? '' : hex(a)}`;
}
