import { filename } from './bird-worker.json';

export interface Hatch {
    id: string;
    portrait: string;
    recipe: string;
}
interface Rendered { image: string; recipe: unknown }

/** A picker owns one worker. Keeping a bird transfers ownership to the pose export. */
export function birdGenerator(savedId?: string) {
    // The first hex digit picks a display name. Keep the other UUID digits random.
    const saved = savedId?.startsWith('custom-') ? savedId[7] : undefined;
    const used = new Set<string>();
    let worker: Worker | undefined;
    let cancel: (() => void) | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    function close() {
        clearTimeout(idle);
        cancel?.();
        worker?.terminate();
        worker = undefined;
    }
    function warm() {
        if (worker) return;
        worker = new Worker('/agent-birds/' + filename);
        worker.onerror = close;
        idle = setTimeout(close, 15000);
    }
    async function render(recipe?: string) {
        if (cancel) close();
        warm();
        clearTimeout(idle);
        const target = worker!;
        try {
            return await new Promise<Rendered>((resolve, reject) => {
                const fail = () => reject(new Error('Could not render this bird'));
                cancel = fail;
                idle = setTimeout(fail, 30000);
                target.onerror = fail;
                target.onmessage = ({ data }: MessageEvent<Rendered | { error: string }>) =>
                    'image' in data && data.image ? resolve(data) : fail();
                target.postMessage(recipe ? JSON.parse(recipe) : null);
            });
        } catch (error) {
            if (worker === target) close();
            throw error;
        } finally {
            if (worker === target) {
                cancel = undefined;
                clearTimeout(idle);
                target.onerror = close;
                idle = setTimeout(close, 15000);
            }
        }
    }
    return {
        close,
        warm() {
            try { warm(); } catch { /* A click can retry and report a failure. */ }
        },
        async preview(): Promise<Hatch> {
            const { image, recipe } = await render();
            const uuid = crypto.randomUUID();
            const digits = '0123456789abcdef';
            if (used.size === digits.length - (saved ? 1 : 0)) used.clear();
            const available = [...digits].filter(digit => digit !== saved && !used.has(digit));
            const digit = available[Math.floor(parseInt(uuid[0]!, 16) * available.length / 16)]!;
            used.add(digit);
            return { id: 'custom-' + digit + uuid.slice(1), recipe: JSON.stringify(recipe), portrait: image };
        },
        async animate(recipe: string) {
            try { return (await render(recipe)).image; }
            finally { close(); }
        },
    };
}
