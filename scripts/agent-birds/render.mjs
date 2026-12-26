// Offline asset authoring only. Run from the chat worktree with the two OR3 art projects alongside it.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const studio = resolve(process.env.BIRD_STUDIO || '../../bird-studio');
const hatch = resolve(process.env.OR3_HATCH || '../../brand/or3-egg/hatch');
const { build } = createRequire(studio + '/package.json')('esbuild');
const { readRecipe } = await import(studio + '/config.js');
const recipes = JSON.parse(readFileSync('scripts/agent-birds/recipes.json', 'utf8'));
const names = Object.keys(recipes);
const defaults = ['barry', 'gpt', 'sprout', 'berry'];
const legacyHatches = new Set(['pebble', 'mango', 'misty', 'mochi', 'juno', 'fern', 'coco', 'sunny']);
for (const id of names) {
    if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('Invalid bird ID');
    readRecipe(recipes[id]);
}

// Take just the shell and celebration pass of the original viewer. Keep its camera,
// lighting, seam, shake, recoil and cap trajectory. Let the cup fall past the portrait.
function shellPass() {
    const viewer = readFileSync(hatch + '/viewer.ts', 'utf8');
    const slice = (from, to) => {
        const start = viewer.indexOf(from), end = viewer.indexOf(to, start);
        if (start < 0 || end < 0) throw Error('Hatch viewer changed. Check ' + from);
        return viewer.slice(start, end);
    };
    return slice('import {', 'import { createBird') + `
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
        const word = { style: {} }, shade = { style: {} }, selected = 'barry';
        ` + slice('const renderer =', '  const cast =') + slice('  const pi =', '    for (const [key, bird]') + `
        cup.position.y = -2.4 * smooth(pop, 0.14, 0.74);
        cup.rotation.z = -0.36 * smooth(pop, 0.14, 0.74);
        confetti(pop, W / 2 / unit / scaleNow);
        renderer.render(scene, cam);
      }
      W = H = 768;
      unit = H / 2.9;
      renderer.setSize(W,H,false);
      cam.top = cam.right = 1.45;
      cam.bottom = cam.left = -1.45;
      cam.updateProjectionMatrix();
      window.paint = i => {
        render(i < 14 ? 2.75 + 1.18 * i / 14 : 3.93 + (i - 14) * 0.085);
        return canvas;
      };
    `;
}

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
async function render(id) {
    const shell = id === 'egg';
    const page = await browser.newPage();
    page.on('pageerror', e => console.error(e.message));
    const result = await build({
        ...(shell ? { stdin: { contents: shellPass(), loader: 'ts', resolveDir: hatch } }
            : { entryPoints: ['scripts/agent-birds/portrait.js'] }),
        alias: { 'bird-studio': studio },
        nodePaths: [studio + '/node_modules'], bundle: true, write: false,
    });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const data = await page.evaluate(({ config, shell }) => {
        if (!shell) window.prepare(config);
        function strip(size, poses, maxKiB) {
            const canvas = document.createElement('canvas');
            canvas.width = size * poses.length;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            poses.forEach((index, i) => ctx.drawImage(window.paint(index), i * size, 0, size, size));
            for (let q = 0.92; q >= 0.48; q -= 0.04) {
                const src = canvas.toDataURL('image/webp', q).split(',')[1];
                if (src.length * 0.75 <= maxKiB * 1024) return src;
            }
            throw Error('Artwork exceeded budget');
        }
        const indices = n => Array.from({ length: n }, (_, i) => i);
        // The 11rem stage needs 352 physical pixels at 2x, including during warmup.
        if (shell) return { egg: strip(384, indices(32), 600), eggPortrait: strip(384, [0], 32) };
        return { portrait: strip(96, [0, 35], 12), poses: strip(96, indices(41), 180) };
    }, { config: recipes[id]?.config, shell });
    await page.close();
    return Object.fromEntries(Object.entries(data).map(([kind, encoded]) =>
        [kind, save(shell ? (kind === 'egg' ? 'hatch' : 'egg-portrait') : id + '-' + kind, encoded)]));
}

function save(name, encoded) {
    const buffer = Buffer.from(encoded, 'base64');
    const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 12);
    const file = name + '-' + hash + '.webp';
    writeFileSync('public/agent-birds/' + file, buffer);
    console.log(name, buffer.length);
    return file;
}

// Use the existing default animations verbatim. Extract just the frames needed
// to browse the picker without downloading any of the full animation strips.
async function thumbnail(page, name, file, frames) {
    const source = readFileSync('public/agent-birds/' + file).toString('base64');
    const encoded = await page.evaluate(async ({ source, frames }) => {
        const image = new Image();
        image.src = 'data:image/webp;base64,' + source;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 96 * frames.length;
        canvas.height = 96;
        const size = image.height;
        const ctx = canvas.getContext('2d');
        frames.forEach((frame, i) => ctx.drawImage(image, frame * size, 0, size, size, i * 96, 0, 96, 96));
        return canvas.toDataURL('image/webp', 0.9).split(',')[1];
    }, { source, frames });
    return save(name + '-portrait', encoded);
}
async function exportArt() {
    const manifest = 'app/components/agents/bird-art.json';
    const existing = () => JSON.parse(readFileSync(manifest, 'utf8'));
    if (process.argv.includes('--egg-only')) {
        const art = { ...existing(), ...await render('egg') };
        writeFileSync(manifest, JSON.stringify(art, null, 4) + '\n');
        return;
    }
    const previous = process.argv.includes('--add-only') ? existing() : undefined;
    const { egg, eggPortrait } = previous ?? await render('egg');
    const birds = {};
    for (const id of names) birds[id] = previous?.birds[id] ?? await render(id);
    const page = await browser.newPage();
    for (const id of defaults) {
        const poses = id + '-poses.webp';
        birds[id] = { portrait: await thumbnail(page, id, poses, [0, 35]), poses };
    }
    const presets = Object.keys(birds).filter(id => !legacyHatches.has(id));
    writeFileSync(manifest, JSON.stringify({ egg, eggPortrait, birds }, null, 4) + '\n');
    writeFileSync('packages/agent-connector/src/contracts/bird-ids.ts',
        '// Generated by scripts/agent-birds/render.mjs\n' +
        'export const birdIds = ' + JSON.stringify(names) + ' as const;\n' +
        'export const birdPresetIds = ' + JSON.stringify(presets) + ' as const;\n');
}

try {
    await exportArt();
} finally {
    await browser.close();
}
