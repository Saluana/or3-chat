import { expect, it, vi } from 'vitest';
import { guardSubmission } from '../attempt';

it('allows five mockups, including repeated prompts, without paying twice for any index', async () => {
    const work = vi.fn(async (index?: number) => index);
    const generate = (index: number, prompt = 'Landing page') => guardSubmission('batch', work, { index, prompt });
    const first = generate(1);
    await expect(generate(1)).rejects.toThrow('Do not retry');
    await first;
    for (const index of [2, 3, 4, 5]) await expect(generate(index)).resolves.toBe(index);
    await expect(generate(4, 'Different wording')).rejects.toThrow('Do not retry');
    await expect(guardSubmission('batch', work, { prompt: ' Landing   page ' })).rejects.toThrow('Do not retry');
    expect(work).toHaveBeenCalledTimes(5);
});

it('accepts distinct unnumbered prompts and honors stricter workspace limits', async () => {
    const work = vi.fn(async (index?: number) => index);
    const generate = (prompt: string) => guardSubmission('unnumbered', work, { prompt, limit: 2 });
    await expect(generate('light')).resolves.toBe(1);
    await expect(generate('light')).rejects.toThrow('Do not retry');
    await expect(generate('dark')).resolves.toBe(2);
    await expect(generate('red')).rejects.toThrow('up to 2');
    await expect(guardSubmission('disabled', work, { prompt: 'test', limit: 0 })).rejects.toThrow('No more images');
    expect(work).toHaveBeenCalledTimes(2);
});

it('keeps the newest 256 replies across reload without saving prompt text', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value),
    });
    try {
        for (let i = 0; i < 260; i++) await guardSubmission('reply-' + i, async () => true);
        const image = { prompt: 'private mockup text', index: 1 };
        await guardSubmission('reload', async () => true, image);
        const raw = storage.get('or-media:recent-attempts')!;
        expect(JSON.parse(raw)).toHaveLength(256);
        expect(raw).not.toContain(image.prompt);
        vi.resetModules();
        const fresh = await import('../attempt');
        await expect(fresh.guardSubmission('reload', async () => true, image)).rejects.toThrow('Do not retry');
        await expect(fresh.guardSubmission('reload', async () => true, { ...image, index: 2 })).resolves.toBe(true);
    } finally { vi.unstubAllGlobals(); }
});

it('stops a batch on uncertain failure even if a later call changes its prompt and index', async () => {
    const work = vi.fn(async () => { throw new Error('network lost'); });
    await expect(guardSubmission('lost', work, { prompt: 'one', index: 1 })).rejects.toThrow('network lost');
    await expect(guardSubmission('lost', work, { prompt: 'two', index: 2 })).rejects.toThrow('Do not retry');
    expect(work).toHaveBeenCalledOnce();
});

it('blocks concurrent and repeated submissions after an ambiguous failure, while permitting a new reply', async () => {
    const generate = vi.fn(async () => { throw new Error('network lost'); });
    const first = guardSubmission('first', generate);
    await expect(guardSubmission('first', generate)).rejects.toThrow('Do not retry');
    await expect(first).rejects.toThrow('network lost');
    await expect(guardSubmission('first', generate)).rejects.toThrow('Do not retry');
    expect(generate).toHaveBeenCalledOnce();
    await expect(guardSubmission('next', async () => 'ok')).resolves.toBe('ok');
    await expect(guardSubmission('next', generate)).rejects.toThrow('Do not retry');
    expect(generate).toHaveBeenCalledOnce();
});
