import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withShopLock } from '../files';

it('allows a replacement host to edit a restored storefront after its old writer stopped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'or3-shop-recovery-'));
    try {
        vi.stubEnv('OR3_ADMIN_DATA_DIR', root);
        const lock = join(root, 'shop/locks/storefront.lock');
        await mkdir(lock, { recursive: true });
        // A managed archive can contain the interrupted lease from the previous container.
        await writeFile(join(lock, 'owner.json'), JSON.stringify({
            schemaVersion: 1, pluginId: 'storefront', ownerId: 'previous-writer', pid: 1,
            hostname: 'previous-container', acquiredAt: 1, heartbeatAt: 1,
        }));
        await expect(withShopLock('storefront', async () => 'saved')).resolves.toBe('saved');
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
}, 15_000);

it.each(['node', 'bun'])('serializes a live %s writer and releases the lock on process death and archive restore', async (runtime) => {
    const root = await mkdtemp(join(tmpdir(), 'or3-shop-lock-'));
    const live = join(root, 'live');
    const restored = join(root, 'restored');
    await mkdir(live);
    const marker = join(live, 'writer');
    const writer = `
        import { withShopLock } from './server/shop/files.ts';
        await withShopLock('storefront', async () => {
            process.stdout.write('locked');
            // The timer must hold the promise, or garbage collection can drop this writer and its lock.
            await new Promise((resolve) => setTimeout(resolve, 60_000));
        });
    `;
    const child = spawn(runtime, runtime === 'bun' ? ['-e', writer] : ['--import', 'tsx', '--input-type=module', '-e', writer], {
        env: { ...process.env, OR3_ADMIN_DATA_DIR: live },
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exit = once(child, 'exit');
    try {
        const [signal] = await Promise.race([once(child.stdout, 'data'), exit.then(() => { throw Error('Writer exited early'); })]);
        expect(signal.toString()).toBe('locked');
        await cp(live, restored, { recursive: true });
        vi.stubEnv('OR3_ADMIN_DATA_DIR', restored);
        await withShopLock('storefront', () => writeFile(join(restored, 'writer'), 'restored'));
        vi.stubEnv('OR3_ADMIN_DATA_DIR', live);
        const next = withShopLock('storefront', () => writeFile(marker, 'next'));
        await new Promise(resolveWait => setTimeout(resolveWait, 150));
        await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
        child.kill('SIGKILL');
        await next;
        expect(await readFile(marker, 'utf8')).toBe('next');
    } finally {
        child.kill('SIGKILL');
        await exit;
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
}, 20_000);
