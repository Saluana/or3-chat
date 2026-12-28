import type { BirdPreference } from '~~/shared/agents/types';
import art from './bird-art.json';

const baseBirds = new Map([
    ['codex', 'gpt'], ['openclaw', 'berry'], ['simulated', 'sprout'], ['hermes', 'barry'],
]);

export const baseBird = (agentKey: string) => baseBirds.get(agentKey) ?? 'barry';
export function activeBird(preference?: BirdPreference) {
    if (preference?.mode === 'preset') return preference.id;
    if (preference?.mode === 'hatched') return preference.lastHatch;
}
export const eggPortrait = '/agent-birds/' + art.eggPortrait;
export const eggStrip = '/agent-birds/' + art.egg;
export const birds = Object.entries(art.birds).map(([id, files]) => ({
    id,
    name: id === 'gpt' ? 'GPT' : id === 'plushbarry' ? 'Plush Barry' : id.charAt(0).toUpperCase() + id.slice(1),
    portrait: '/agent-birds/' + files.portrait,
    poses: '/agent-birds/' + files.poses,
}));
export type Bird = typeof birds[number];
export const findBird = (id?: string) => birds.find(bird => bird.id === id);

export function agentPhoto(avatar?: string) {
    return avatar && avatar.length <= 64 * 1024 &&
        /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar) ? avatar : undefined;
}

export function preferredPhoto(avatar?: string, bird?: BirdPreference) {
    return !bird || bird.mode === 'auto' ? agentPhoto(avatar) : undefined;
}

export function displayedBird(id?: string) {
    if (id?.startsWith('custom-')) {
        const names = ['Sage', 'Poppy', 'Kiwi', 'Ollie', 'Clover', 'Miso', 'Fig', 'Pipkin',
            'Scout', 'Sunny', 'Juniper', 'Nori', 'Bean', 'Cookie', 'Pepper', 'Mochi'];
        return { id, name: names[parseInt(id[7] ?? '', 16)] ?? 'Hatched', portrait: '', poses: '' };
    }
    return findBird(id);
}

// Share decodes between rows without pinning the entire flock in memory.
const loading = new Map<string, Promise<void>>();
export function loadBirdImage(url: string) {
    const pending = loading.get(url);
    if (pending) return pending;
    const image = new Image();
    image.src = url;
    const ready = image.decode().finally(() => loading.delete(url));
    loading.set(url, ready);
    return ready;
}
