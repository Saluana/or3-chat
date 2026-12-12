import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fileSnapshot } from '../file-snapshot';

it('shares a cold read and reuses it across pages until another writer renames a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'or3-catalog-snapshot-'));
    try {
        const snapshot = fileSnapshot<number>(30_000);
        const load = vi.fn(async () => load.mock.calls.length);
        const browse = () => snapshot([dir], load);
        expect(await Promise.all(Array.from({ length: 20 }, browse))).toEqual(Array(20).fill(1));
        expect(await browse()).toBe(1);
        // Write elsewhere, then replace inside the observed catalog directory.
        const staging = `${dir}.listing`;
        await writeFile(staging, 'new');
        await rename(staging, join(dir, 'listing.json'));
        expect(await browse()).toBe(2);
        expect(load).toHaveBeenCalledTimes(2);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

it('does not keep a failed catalog read or return an older success', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'or3-catalog-snapshot-'));
    try {
        const snapshot = fileSnapshot<string>(30_000);
        const load = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('old').mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce('new');
        expect(await snapshot([dir], load)).toBe('old');
        await writeFile(join(dir, 'changed.json'), 'new');
        await expect(snapshot([dir], load)).rejects.toThrow('read failed');
        expect(await snapshot([dir], load)).toBe('new');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
