import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { birdAppearanceFromRecipe, isBirdAppearance } from '../../packages/agent-connector/src/contracts/bird-appearance';
import { birdIds, birdPresetIds } from '../../packages/agent-connector/src/contracts/bird-ids';
import worker from '../../app/components/agents/bird-worker.json';
import home from '../../app/components/agents/bird-home.json';
import art from '../../app/components/agents/bird-art.json';
import recipes from '../agent-birds/recipes.json';
import { homeMotion } from '../../packages/bird-core/home-motion.js';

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
    check(art.egg, 32, 384, 600);
    check(art.eggPortrait, 1, 384, 32);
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

it('ships eleven transparent full-body poses for each preset and legacy hatch within the Home artwork budget', () => {
    const images = JSON.parse(readFileSync('app/components/agents/full-birds.json', 'utf8')) as Record<string, string>;
    expect(Object.keys(images).sort()).toEqual(Object.keys(art.birds).sort());
    for (const [id, file] of Object.entries(images)) {
        const data = readFileSync('public/agent-birds/' + file);
        const hash = createHash('sha256').update(data).digest('hex').slice(0, 12);
        expect(file).toBe(id + '-full-' + hash + '.webp');
        expect(data.byteLength).toBeLessThanOrEqual(160 * 1024);
        expect(data.toString('ascii', 8, 16)).toBe('WEBPVP8X');
        expect(data[20]! & 16).toBe(16);
        const dimensions = [24, 27].map(offset => data.readUIntLE(offset, 3) + 1);
        expect(dimensions).toEqual([11 * 288, 288]);
    }
});

it('ships a standalone, licensed Home model that loads without a graphics context', async () => {
    const data = readFileSync('public/agent-birds/' + home.filename);
    const hash = createHash('sha256').update(data).digest('hex').slice(0, 12);
    expect(home.filename).toBe(`home-${hash}.js`);
    expect(data.byteLength).toBeLessThan(1100 * 1024);
    expect(data.toString('utf8', 0, 512)).toContain('three.js authors');
    const url = new URL('../../public/agent-birds/' + home.filename, import.meta.url);
    const studio = await import(/* @vite-ignore */ url.href);
    expect(Object.keys(studio)).toEqual(['createHomeBird']);
    expect(() => studio.createHomeBird(null, '__proto__')).toThrow('Unknown Home bird');
    const id = 'custom-12345678-1234-4123-8123-123456789abc';
    expect(() => studio.createHomeBird(null, id)).toThrow('Unknown Home bird');
    for (const patch of [{ name: 'Private' }, { hat: 'https://example.invalid' }, { width: 50 }, { rayCount: 3.1 },
        { irisColor: 'url(photo)' }, { wingShape: 'constructor' }, { beadEyes: 1 }, { speed: 1 }, { bodyColor: null }]) {
        const appearance = { bodyColor: '#abcd00', ...patch };
        expect(isBirdAppearance(appearance)).toBe(false);
        expect(() => studio.createHomeBird(null, id, 0, appearance)).toThrow('Unknown Home bird');
    }
});

it('preserves only visual Studio values from existing portrait recipes', () => {
    for (const { config } of Object.values(recipes)) {
        const { name, prop, accessory, speed, ...visual } = config;
        const appearance = birdAppearanceFromRecipe(JSON.stringify({ version: 1, pose: 'portrait', config }));
        expect(appearance, name).toEqual(visual);
    }
    expect(birdAppearanceFromRecipe('bad data')).toBeUndefined();
    expect(birdAppearanceFromRecipe(JSON.stringify({ version: 1, pose: 'portrait', config: { name: 'private' } }))).toBeUndefined();
});

it.each([0, 0.5, 0.99])('starts upright and plays one slow strike per interval at phase %s', phase => {
    let time = 0;
    const transform = { clone() {}, lerp() {}, slerp() {} };
    const pose = homeMotion({
        root: { getObjectsByProperty: () => [] },
        body: { position: transform, quaternion: transform, scale: transform, rotation: { x: 0, y: 0 } },
        pose: (_mode: string, clip: number) => { time = clip; },
    }, phase);
    const sample = (seconds: number) => {
        pose(seconds);
        return time;
    };
    expect(sample(0)).toBeCloseTo(3.38);
    expect(sample(3.56)).toBeCloseTo(3.56);
    expect(sample(8.76)).toBeCloseTo(3.56);
    const period = 30 + 30 * phase;
    // Studio's three contacts occupy 0.85, 1.35 and 2.75 seconds of the source.
    // Only the last one may play, and only in the short window around the target.
    const contacts: number[] = [];
    let touching = false;
    for (let i = 0; i < period * 2.5 * 60; i++) {
        const seconds = i / 60;
        const t = sample(seconds);
        if (t < 1.95 || t > 3.56) throw Error('Unexpected Studio time ' + t);
        const contact = t >= 2.75 && t <= 2.79;
        if (contact && !touching) contacts.push(seconds);
        touching = contact;
    }
    expect(contacts).toHaveLength(2);
    for (const [i, first] of contacts.entries()) {
        const strike = period * (i + 1);
        expect(first).toBeCloseTo(strike, 1);
        expect(sample(strike)).toBeCloseTo(2.77);
        expect(sample(strike + 0.2) - sample(strike - 0.2)).toBeCloseTo(0.2);
        expect(sample(strike + 2)).toBeGreaterThanOrEqual(3.38);
    }
});
