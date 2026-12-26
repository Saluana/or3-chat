// Bundled offline by scripts/agent-birds/home.mjs. The host owns visibility and the animation clock.
import { DirectionalLight, HemisphereLight, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { createBird } from 'bird-studio/barry.js';
import { disposeBird } from 'bird-studio/render.js';
import { birds, lens, options } from 'or3:home-birds';
import { isBirdAppearance } from '../agent-connector/src/contracts/bird-appearance.ts';
import { homeFrame } from './home-frame.js';
import { homeMotion } from './home-motion.js';

// Studio's key, fill and rims. Use a broad hemisphere fill in place of baking
// an environment cube and running multiple contact passes for every small tile.
function light(scene) {
    function lamp(color, power, x, y, z) {
        const source = new DirectionalLight(color, power);
        source.position.set(x, y, z);
        scene.add(source);
    }
    lamp(0xfff4e9, 2.42, -3.28, 7.1, 4.85);
    lamp(0xdde9ff, 0.85, 4.88, 1.47, 3.62);
    lamp(0xc3dcff, 3.32, 3.19, 4.08, -5.02);
    lamp(0xffe2cb, 1.21, -3.72, 2.18, -4.34);
    scene.add(new HemisphereLight(0xf5f7ff, 0xffdfca, 0.67));
}

export function createHomeBird(canvas, id, phase = 0.5, appearance) {
    const preset = Object.hasOwn(birds, id) ? birds[id] : undefined;
    if (!preset && (!/^custom-[a-f0-9-]{36}$/.test(id) || !isBirdAppearance(appearance))) throw Error('Unknown Home bird');
    const config = preset?.config ?? { ...birds.barry.config, ...appearance };
    let cx, cy, side;
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    const camera = new PerspectiveCamera(lens.fov, 1, 0.1, 30);
    camera.position.fromArray(lens.eye);
    camera.lookAt(...lens.target);
    const scene = new Scene();
    let bird, pose;
    let width, height;
    let disposed = false;
    let preparing, cancelPreparation;
    function dispose() {
        if (disposed) return;
        disposed = true;
        cancelPreparation?.();
        if (bird) {
            scene.remove(bird.root);
            disposeBird(bird.root);
            bird = pose = undefined;
        }
        renderer.dispose();
        if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
    }
    try {
        light(scene);
        bird = createBird({ ...config }, options);
        [cx, cy, side] = preset?.frame ?? homeFrame(bird, camera, true);
        pose = homeMotion(bird, phase);
        pose(0);
        scene.add(bird.root);
    } catch (error) {
        dispose();
        throw error;
    }

    // Like Three's compileAsync, but stop polling before disposal releases
    // the materials, including when Home is hidden or another bird replaces it.
    function prepare() {
        if (disposed || !renderer.extensions.has('KHR_parallel_shader_compile')) return Promise.resolve();
        if (preparing) return preparing;
        renderer.compile(scene, camera);
        preparing = new Promise((resolve, reject) => {
            let timer;
            const deadline = performance.now() + 10000;
            function finish(error) {
                clearTimeout(timer);
                cancelPreparation = undefined;
                if (error) reject(error);
                else resolve();
            }
            function check() {
                try {
                    if (renderer.getContext().isContextLost()) throw Error('Home bird context lost');
                    if (renderer.info.programs.every(program => program.isReady())) return finish();
                    if (performance.now() >= deadline) throw Error('Home bird shaders timed out');
                    timer = setTimeout(check, 16);
                } catch (error) {
                    finish(error);
                }
            }
            cancelPreparation = finish;
            check();
        });
        return preparing;
    }

    return {
        prepare,
        paint(seconds) {
            if (!bird || !canvas.width || !canvas.height) return;
            if (width !== canvas.width || height !== canvas.height) {
                width = canvas.width;
                height = canvas.height;
                renderer.setSize(width, height, false);
                const scale = side / Math.min(width, height);
                camera.setViewOffset(1, 1, cx - width * scale / 2, cy - height * scale / 2, width * scale, height * scale);
            }
            pose(seconds);
            renderer.render(scene, camera);
        },
        dispose,
    };
}
