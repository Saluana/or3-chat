// Bird Studio is the source of truth. The art build resolves these against the
// same installation as the editor and bundles only the modules the worker uses.
import { OrthographicCamera, WebGLRenderer, Scene } from 'three';
import { createBird } from 'bird-studio/barry.js';
import { lightStudio } from 'bird-studio/lighting.js';
import { disposeBird } from 'bird-studio/render.js';
import { presets, randomBird, recipe } from 'bird-studio/config.js';
export { readRecipe } from 'bird-studio/config.js';

export function hatchRecipe() {
    // Keep the silhouette readable at tab size. The editor supplies everything else.
    const config = randomBird(presets.barry, ['prop', 'accessory', 'speed']);
    return recipe({ ...config, prop: 'none', accessory: 'none', speed: 1 });
}

export function portraitStudio(canvas, preview = false) {
    const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setSize(preview ? 128 : 192, preview ? 128 : 192, false);
    const scene = new Scene();
    lightStudio(scene, renderer);
    if (preview) renderer.shadowMap.enabled = false;
    const half = 1.52;
    const camera = new OrthographicCamera(-half, half, half, -half, 0.1, 30);
    let bird;
    function clear() {
        if (!bird) return;
        scene.remove(bird.root);
        disposeBird(bird.root);
        bird = undefined;
    }
    function prepare(config) {
        clear();
        bird = createBird(config, { fur: preview ? 0.045 : 0.32, initialPose: 'portrait', preview });
        scene.add(bird.root);
        camera.position.set(0, 2.38 + bird.form.rise, 9);
    }
    function paint(i) {
        const sleep = i >= 35;
        const arc = (from, to) => i < from || i > to ? 0 : Math.sin(Math.PI * (i - from) / (to - from));
        const inhale = arc(31, 34) + arc(35, 40);
        const look = arc(14, 22);
        bird.pose('portrait', sleep ? 3.56 : i < 5 ? [0,3.495,3.56,3.645,0][i] : arc(5, 13) * 1.12);
        bird.body.rotation.x += (sleep ? 0.14 : 0) - 0.24 * look + 0.17 * arc(23, 30);
        bird.body.rotation.z += sleep ? -0.12 : 0.07 * look;
        bird.body.scale.y += 0.023 * inhale;
        bird.body.position.y += 0.027 * inhale;
        renderer.render(scene, camera);
        return renderer.domElement;
    }
    return { prepare, clear, paint };
}
