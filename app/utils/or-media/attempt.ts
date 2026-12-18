import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { DEFAULT_CHAT_LIMITS } from '~~/shared/chat/chat-limits';

// One entry per reply and media type. A closed entry blocks videos and any
// further charges after an uncertain outcome. Never persist raw prompts.
type Slots = Record<number, string>;
type ImageRequest = { prompt: string; index?: number; limit?: number };
const recent = new Map<string, Slots | null>();
const ledger = 'or-media:recent-attempts';

function restore() {
    try {
        const saved: unknown = JSON.parse(sessionStorage.getItem(ledger) ?? '[]');
        if (!Array.isArray(saved)) return;
        for (const item of saved.slice(-256)) {
            if (typeof item === 'string') recent.set(item, null); // Older one-shot entries.
            else if (Array.isArray(item) && typeof item[0] === 'string' && !recent.has(item[0]))
                recent.set(item[0], item[1] && typeof item[1] === 'object' ? item[1] : null);
        }
    } catch { /* in-memory fallback */ }
}

function remember(key: string, slots: Slots | null) {
    recent.delete(key);
    recent.set(key, slots);
    while (recent.size > 256) recent.delete(recent.keys().next().value!);
    try { sessionStorage.setItem(ledger, JSON.stringify([...recent])); } catch { /* optional */ }
}

export async function guardSubmission<T>(key: string, work: (index?: number) => Promise<T>, image?: ImageRequest) {
    if (!recent.size) restore();
    const previous = recent.get(key);
    const blocked = 'Generation already attempted in this reply. Do not retry. Ask the user before trying again.';
    if (previous === null) throw new Error(blocked);
    if (!image) {
        remember(key, null);
        return work();
    }
    const slots = previous ?? {};
    const limit = Math.min(DEFAULT_CHAT_LIMITS.generatedImages, image.limit ?? DEFAULT_CHAT_LIMITS.generatedImages);
    if (limit <= 0) throw new Error('No more images are allowed in this reply. Do not retry.');
    const fingerprint = 'v2:' + toolCallFingerprint('image', JSON.stringify(image.prompt.trim().replace(/\s+/g, ' ')));
    // Some models omit numbering. Accept distinct prompts, but require an
    // explicit new index for another variation of exactly the same prompt.
    // Older hashes depended on tool names. Only a numbered slot can
    // safely distinguish a new request from a replay of an older one.
    if (image.index === undefined && Object.values(slots).some(hash =>
        typeof hash !== 'string' || !hash.startsWith('v2:') || hash === fingerprint)) throw new Error(blocked);
    let index = image.index ?? 1;
    if (image.index === undefined) while (index <= limit && slots[index]) index++;
    if (!Number.isInteger(index) || index < 1 || index > limit || Object.keys(slots).length >= limit)
        throw new Error('This reply allows up to ' + limit + ' generated images. Do not retry.');
    if (slots[index]) throw new Error('Image ' + index + ' was already requested in this reply. Do not retry.');
    slots[index] = fingerprint;
    remember(key, slots);
    try { return await work(index); }
    catch (error) { remember(key, null); throw error; }
}
