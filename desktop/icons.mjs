import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';

mkdirSync('icons', { recursive: true });
const source = readFileSync('icons-src/app-icon.svg', 'utf8');
async function draw(svg, size, path) {
    const image = await loadImage(Buffer.from(svg));
    const canvas = createCanvas(size, size);
    canvas.getContext('2d').drawImage(image, 0, 0, size, size);
    writeFileSync(path, canvas.toBuffer('image/png'));
}
const menubar = (state, size, path) => draw(readFileSync('icons-src/menubar-' + state + '.svg', 'utf8'), size, path);
await draw(source, 512, 'icons/icon.png');

// macOS 26 and later draw the tile, its edge and its dark and tinted looks themselves, from separate layers.
// An icon drawn by hand gets a grey plate behind it at small sizes. This also makes the pictures for older ones.
const layered = 'icons/OR3.icon';
mkdirSync(layered + '/Assets', { recursive: true });
const part = (id) => {
    const found = source.match(new RegExp('<g id="' + id + '"[\\s\\S]*?</g>'));
    if (!found) throw Error('No ' + id + ' in the icon.');
    return '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">' +
        '<g transform="translate(512 512) scale(1.02) translate(-511.5 -511)">' + found[0] + '</g></svg>';
};
for (const id of ['mark', 'sparkle']) writeFileSync(layered + '/Assets/' + id + '.svg', part(id));
const group = (id) => ({
    layers: [{ glass: false, 'image-name': id + '.svg', name: id }],
    shadow: { kind: 'neutral', opacity: id === 'mark' ? 0.5 : 0 },
    translucency: { enabled: false, value: 0.5 },
});
writeFileSync(layered + '/icon.json', JSON.stringify({
    fill: { 'linear-gradient': ['srgb:0.09020,0.12549,0.20000,1.00000', 'srgb:0.04314,0.05882,0.10196,1.00000'] },
    groups: [group('sparkle'), group('mark')],
    'supported-platforms': { squares: ['macOS'] },
}, null, 2));
mkdirSync('icons/layered', { recursive: true });
execFileSync('xcrun', ['actool', layered, '--compile', 'icons/layered', '--app-icon', 'OR3', '--platform', 'macosx',
    '--target-device', 'mac', '--minimum-deployment-target', '14.0', '--output-partial-info-plist', 'icons/layered/icon.plist',
    '--errors', '--warnings', '--output-format', 'human-readable-text'], { stdio: 'inherit' });

for (const state of ['ready', 'paused', 'working', 'needs-you']) {
    const base = 'icons/menubar-' + state;
    await menubar(state, 18, base + '.png');
    await menubar(state, 36, base + '@2x.png');
}
