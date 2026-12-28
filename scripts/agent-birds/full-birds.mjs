// Offline only. Recreate the same whole birds as Studio's transparent exports,
// using frozen recipes for the hatches and birds without a Studio export.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';

const studio = resolve(process.env.BIRD_STUDIO || '../../bird-studio');
const recipes = JSON.parse(readFileSync('scripts/agent-birds/recipes.json', 'utf8'));
const { build } = createRequire(studio + '/package.json')('esbuild');
const { presets } = await import(studio + '/config.js');
const source = await build({
    entryPoints: ['scripts/agent-birds/full-poses.js'],
    alias: { 'bird-studio': studio },
    nodePaths: [studio + '/node_modules'], bundle: true, write: false,
});

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: source.outputFiles[0].text });
    const images = {};
    for (const id of ['barry', 'berry', 'gpt', 'sprout', ...Object.keys(recipes)]) {
        const recipe = recipes[id];
        // Seeded hatches and the five newer characters keep their frozen designs.
        // The original Studio cast includes its props and accessories on Home.
        const frozen = recipe && (recipe.preset !== id || ['raven', 'ledger', 'snip', 'quill', 'ripple'].includes(id));
        const config = frozen ? recipe.config : presets[id];
        if (!config) throw Error('Missing recipe for ' + id);
        const encoded = await page.evaluate(config => window.fullBird(config), { ...config, speed: 1 });
        const bytes = Buffer.from(encoded, 'base64');
        const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
        images[id] = id + '-full-' + hash + '.webp';
        writeFileSync('public/agent-birds/' + images[id], bytes);
        console.log(id, bytes.length);
    }
    writeFileSync('app/components/agents/full-birds.json', JSON.stringify(images, null, 4) + '\n');
} finally {
    await browser.close();
}
