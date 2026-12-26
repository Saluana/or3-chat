import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { birdIds, birdPresetIds } from '../../packages/agent-connector/src/contracts/bird-ids';
import worker from '../../app/components/agents/bird-worker.json';
import art from '../../app/components/agents/bird-art.json';
import recipes from '../agent-birds/recipes.json';

it('ships the advertised flock, in the pose order and size expected by the UI', () => {
    const defaults = ['barry', 'gpt', 'sprout', 'berry'];
    expect(Object.keys(art.birds)).toEqual([...birdIds, ...defaults]);
    expect(new Set(birdPresetIds).size).toBe(birdPresetIds.length);
    for (const id of birdPresetIds) expect(art.birds).toHaveProperty(id);
    const presets = new Set<string>(birdPresetIds);
    for (const id of defaults) expect(presets.has(id)).toBe(true);
    expect(Object.keys(recipes)).toEqual(birdIds);
    function check(file: string, frames: number, size: number, kib: number) {
        expect(file).toMatch(/^[a-z0-9-]+\.webp$/);
        const data = readFileSync('public/agent-birds/' + file);
        expect(data.byteLength).toBeLessThanOrEqual(kib * 1024);
        expect(file).toContain(createHash('sha256').update(data).digest('hex').slice(0, 12));
        // Transparent WebP uses the extended header with 24-bit width/height minus one.
        expect(data.toString('ascii', 8, 16)).toBe('WEBPVP8X');
        expect(data.readUIntLE(24, 3) + 1).toBe(size * frames);
        expect(data.readUIntLE(27, 3) + 1).toBe(size);
    }
    check(art.egg, 32, 192, 200);
    check(art.eggPortrait, 1, 96, 12);
    for (const [id, { portrait, poses }] of Object.entries(art.birds)) {
        check(portrait, 2, 96, 12);
        if (defaults.includes(id)) expect(poses).toBe(id + '-poses.webp');
        else check(poses, 41, 96, 180);
    }
});

it('ships the matching on-demand Bird Studio worker within budget', () => {
    const data = readFileSync('public/agent-birds/' + worker.filename);
    const hash = createHash('sha256').update(data).digest('hex').slice(0, 12);
    expect(worker.filename).toBe(`generator-${hash}.js`);
    expect(data.byteLength).toBeLessThan(1100 * 1024);
});
