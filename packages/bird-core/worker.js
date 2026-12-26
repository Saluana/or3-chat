import { hatchRecipe, portraitStudio, readRecipe } from './index.js';

// One WebGL context for the lifetime of a picker. No animation loop.
const studio = portraitStudio(new OffscreenCanvas(128, 128), true);
let current;
async function render(input) {
    const recipe = input ? readRecipe(input) : hatchRecipe();
    // Keep the exact preview model until the next roll, export or idle timeout.
    // If the worker already went idle, recreate it from the frozen recipe.
    if (!input || JSON.stringify(input) !== current) {
        studio.prepare(recipe.config);
        current = JSON.stringify(recipe);
    }
    const frames = input ? Array.from({ length: 41 }, (_, i) => i) : [0, 35];
    const strip = new OffscreenCanvas(96 * frames.length, 96);
    const ctx = strip.getContext('2d');
    // Reuse identical neutral poses and mirrored motion instead of redrawing them.
    const sources = [0,1,2,3,0, 0,6,7,8,9,8,7,6,0, 0,15,16,17,18,17,16,15,0,
        0,24,25,26,26,25,24,0, 0,32,32,0, 35,36,37,37,36,35];
    frames.forEach((frame, i) => {
        const from = sources[frame];
        if (input && from !== frame) ctx.drawImage(strip, from * 96, 0, 96, 96, i * 96, 0, 96, 96);
        else ctx.drawImage(studio.paint(frame), i * 96, 0, 96, 96);
    });
    if (input) studio.clear();
    const blob = await strip.convertToBlob({ type: 'image/webp', quality: 0.85 });
    return { recipe, image: new FileReaderSync().readAsDataURL(blob) };
}
self.onmessage = async ({ data }) => {
    try {
        self.postMessage(await render(data));
    } catch (error) {
        self.postMessage({ error: String(error) });
    }
};
