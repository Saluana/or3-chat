import { PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { createBird } from 'bird-studio/barry.js';
import { lightStudio } from 'bird-studio/lighting.js';
import { disposeBird } from 'bird-studio/render.js';

const renderer = new WebGLRenderer({ antialias: true, alpha: true });
const scene = new Scene();
lightStudio(scene, renderer);
const side = 544;
renderer.setSize(side, side, false);
const camera = new PerspectiveCamera(28, 1, 0.1, 30);
camera.position.set(-0.29, 2.94, 12.6);
camera.lookAt(0, 1.98, 0);

function prepare(config) {
    const bird = createBird(config, { fur: 0.45, initialPose: 'portrait' });
    scene.add(bird.root);
    const eyes = bird.root.getObjectsByProperty('name', 'Gaze');
    return {
        paint(index) {
            // Studio's own eyelids, with three steps of turn in each
            // direction. The eyes lead and the feet stay planted.
            const sleep = index >= 9;
            const turn = [0, 0, 0, -0.25, -0.7, -1, 0.25, 0.7, 1, 0, 0][index];
            bird.pose('portrait', sleep || index === 2 ? 3.56 : index === 1 ? 3.495 : 0);
            for (const eye of eyes) eye.rotation.y += 0.26 * Math.sign(turn) * Math.sqrt(Math.abs(turn));
            bird.body.rotation.y += 0.23 * turn;
            bird.body.rotation.z += sleep ? -0.1 : -0.055 * turn;
            bird.body.rotation.x += sleep ? 0.14 : -0.04 * Math.abs(turn);
            if (index === 10) {
                bird.body.scale.y += 0.023;
                bird.body.position.y += 0.027;
            }
            renderer.render(scene, camera);
            return renderer.domElement;
        },
        dispose() {
            scene.remove(bird.root);
            disposeBird(bird.root);
        },
    };
}

window.fullBird = config => {
    const bird = prepare(config);
    const size = 288;
    const frames = [];
    let left = side, top = side, right = -1, bottom = -1;
    for (let i = 0; i < 11; i++) {
        const frame = document.createElement('canvas');
        frame.width = frame.height = side;
        const ctx = frame.getContext('2d');
        ctx.drawImage(bird.paint(i), 0, 0);
        const { data } = ctx.getImageData(0, 0, side, side);
        let visible = 0;
        for (let j = 0; j < side * side; j++) if (data[4 * j + 3]) {
            const x = j % side, y = Math.floor(j / side);
            left = Math.min(left, x);
            top = Math.min(top, y);
            right = Math.max(right, x);
            bottom = Math.max(bottom, y);
            visible++;
        }
        if (!visible || left < 1 || top < 1 || right >= side - 1 || bottom >= side - 1) throw Error('Check framing of pose ' + i);
        frames.push(frame);
    }
    bird.dispose();
    // Use the union of all silhouettes. Per-frame crops make the feet slide.
    const extent = Math.max(right - left, bottom - top) + 13;
    const x = (right + left + 1 - extent) / 2;
    const y = (bottom + top + 1 - extent) / 2;
    const canvas = document.createElement('canvas');
    canvas.width = size * frames.length;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    frames.forEach((frame, i) => ctx.drawImage(frame, x, y, extent, extent, i * size, 0, size, size));
    for (let q = 0.84; q >= 0.55; q -= 0.04) {
        const src = canvas.toDataURL('image/webp', q).split(',')[1];
        if (src.length * 0.75 <= 160 * 1024) return src;
    }
    throw Error('Full bird exceeded budget');
};
