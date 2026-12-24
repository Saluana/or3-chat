import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const folder = 'icons/OR3.iconset';
mkdirSync(folder, { recursive: true });
async function png(name, size, path) {
    const image = await loadImage('icons-src/' + name + '.svg');
    const canvas = createCanvas(size, size);
    canvas.getContext('2d').drawImage(image, 0, 0, size, size);
    writeFileSync(path, canvas.toBuffer('image/png'));
}
for (const size of [16, 32, 128, 256, 512]) {
    const base = folder + '/icon_' + size + 'x' + size;
    await png('app-icon', size, base + '.png');
    await png('app-icon', 2 * size, base + '@2x.png');
}
await png('app-icon', 512, 'icons/icon.png');
execFileSync('iconutil', ['-c', 'icns', '-o', 'icons/OR3.icns', folder]);
for (const state of ['ready', 'paused', 'working', 'needs-you']) {
    const name = 'menubar-' + state;
    await png(name, 18, 'icons/' + name + '.png');
    await png(name, 36, 'icons/' + name + '@2x.png');
}
