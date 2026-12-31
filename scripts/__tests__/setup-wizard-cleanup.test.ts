import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stopAppServer } from '../../tests/e2e/fixtures/setup-wizard-app';
import { removeFixture } from '../test/e2e-cleanup';
import { reservePort } from '../test/e2e-launch';

// Real disposable listeners verify that the harness never signals an unrelated
// service even if it appears on the expected port during teardown.
describe('setup wizard test cleanup', () => {
    const children: ChildProcess[] = [];
    const roots: string[] = [];
    afterEach(async () => {
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGTERM');
                await new Promise<void>(resolve => child.once('exit', () => resolve()));
            }
        }
        for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
    });

    async function fixture() {
        const root = await mkdtemp(join(tmpdir(), 'or3-wizard-instance-'));
        roots.push(root);
        return root;
    }

    async function listen(cwd: string) {
        const child = spawn(process.execPath, ['-e', `
            require('node:http').createServer((req, res) => res.end('fixture'))
                .listen(0, '127.0.0.1', function () { console.log(this.address().port); });
        `], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        children.push(child);
        const port = await new Promise<number>((resolve, reject) => {
            child.stdout!.once('data', data => resolve(Number(String(data).trim())));
            child.once('error', reject);
            child.once('exit', () => reject(new Error('fixture exited before listening')));
        });
        return { child, port };
    }

    it('removes read-only extensions without changing linked dependency permissions', async () => {
        const instance = await fixture();
        const dependency = await fixture();
        const extension = join(instance, 'extension');
        await mkdir(extension);
        await symlink(dependency, join(extension, 'node_modules'));
        await writeFile(join(extension, 'manifest.json'), '{}');
        await chmod(dependency, 0o500);
        await chmod(extension, 0o500);
        try {
            await removeFixture(instance);
            await expect(lstat(instance)).rejects.toMatchObject({ code: 'ENOENT' });
            await removeFixture(instance, 'ignore-missing');
            await expect(removeFixture(instance)).rejects.toMatchObject({ code: 'ENOENT' });
            expect((await lstat(dependency)).mode & 0o777).toBe(0o500);
        } finally {
            await chmod(dependency, 0o700);
            await chmod(extension, 0o700).catch(() => {});
        }
    });

    it('stops a listener owned by the disposable instance', async () => {
        const instance = await fixture();
        const { child, port } = await listen(instance);
        await expect(reservePort(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
        stopAppServer(port, instance);
        await new Promise<void>(resolve => child.once('exit', () => resolve()));
        expect(child.signalCode).toBe('SIGTERM');
        // The first probe must have released the port before the second can bind.
        expect(await reservePort(port)).toBe(port);
        expect(await reservePort(port)).toBe(port);
    });

    it('refuses to stop a listener outside the disposable instance', async () => {
        const instance = await fixture();
        const unrelated = await fixture();
        const { child, port } = await listen(unrelated);
        try { stopAppServer(port, instance); } catch { /* A refusal is also safe. */ }
        // Give an incorrectly signalled subprocess time to terminate.
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(child.exitCode === null && child.signalCode === null).toBe(true);
        expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('fixture');
    });
});
