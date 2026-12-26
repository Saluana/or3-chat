import { homeMotion } from './home-motion.js';

// Use a fixed view across all poses. Presets are measured offline. A hatch is measured
// once, on its actual rig, with fewer samples and a small extra margin for the crest.
export function homeFrame(bird, camera, custom = false) {
    camera.updateMatrixWorld();
    const projection = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const matrix = projection.clone();
    const point = camera.position.clone();
    const pose = homeMotion(bird, 0.5);
    // Cover both idle glances, a blink, the entire strike and the exact contact.
    const samples = custom ? [0, 5, 11.5, 44, 44.7, 45, 45.3, 46] : [0, 3.56, 5, 11.5, ...Array.from({ length: 31 }, (_, i) => 43.3 + i / 10)];
    for (const time of samples) {
        pose(time);
        bird.root.updateMatrixWorld(true);
        bird.root.traverseVisible(mesh => {
            if (!mesh.isMesh) return;
            matrix.multiplyMatrices(projection, mesh.matrixWorld);
            const vertices = mesh.geometry.attributes.position;
            for (let j = 0; j < vertices.count; j += custom ? 5 : 1) {
                point.fromBufferAttribute(vertices, j).applyMatrix4(matrix);
                left = Math.min(left, point.x);
                right = Math.max(right, point.x);
                top = Math.min(top, -point.y);
                bottom = Math.max(bottom, -point.y);
            }
        });
    }
    const side = Math.max(right - left, bottom - top) * (custom ? 0.55 : 0.54);
    if (!Number.isFinite(side) || side <= 0) throw Error('Invalid Home bird framing');
    return [(left + right + 2) / 4, (top + bottom + 2) / 4, side].map(n => Number(n.toFixed(6)));
}
