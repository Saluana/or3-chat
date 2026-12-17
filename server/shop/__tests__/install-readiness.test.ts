import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { storageReady } from '../install-readiness';

it('checks capacity on the installation volume without creating missing folders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shop-storage-'));
    try {
        const target = join(root, 'extensions');
        expect(await storageReady(join(target, 'packages'), 1)).toBe(true);
        expect(await storageReady(target, Number.MAX_SAFE_INTEGER)).toBe(false);
        await writeFile(target, '');
        expect(await storageReady(target, 1)).toBe(false);
        expect(await storageReady(join(target, 'packages'), 1)).toBe(false);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
