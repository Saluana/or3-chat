import pixelarticons from '@iconify-json/pixelarticons/icons.json';
import icons from './icons.config';

const sourceIcons: Record<string, { body: string; width?: number; height?: number }> =
    pixelarticons.icons;
const prefix = 'retro-pixel';
const names = new Set(
    Object.values(icons)
        .filter((name) => name.startsWith(`${prefix}:`))
        .map((name) => name.slice(prefix.length + 1))
);

export default {
    prefix,
    width: pixelarticons.width,
    height: pixelarticons.height,
    icons: Object.fromEntries(
        [...names].map((name) => {
            const icon = sourceIcons[name];
            if (!icon) throw new Error(`Unknown Retro icon: ${name}`);
            return [name, icon];
        })
    ),
};
