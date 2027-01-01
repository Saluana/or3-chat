import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runPlaywrightChild, spawnPlaywright, stopDevServer } from '../test/e2e-launch';
import { openRouterKey, sqliteProfile } from '../test/e2e-profile';
import { openFixtureVault } from '../test/e2e-vault';

// Browser journeys only see the final process. Inspect the launch boundary
// without starting a browser, vault, or model service.
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), secrets: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../shared/dev/secrets', () => ({ prepareSourceSecrets: mocks.secrets }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });

it('isolates disposable stores and signing secrets without importing parent credentials', () => {
    const first = sqliteProfile('a', 'owner@example.test', 'fixture');
    const second = sqliteProfile('b', 'owner@example.test', 'fixture');
    expect(first).toMatchObject({
        OR3_AUTH_REGISTRATION_MODE: 'invite_only', OR3_AUTH_AUTO_PROVISION: 'false', OR3_GUEST_ACCESS_ENABLED: 'false',
        OR3_BASIC_AUTH_DB_PATH: join('a', 'auth.sqlite'), OR3_SQLITE_DB_PATH: join('a', 'sync.sqlite'),
        OR3_SYNC_PROVIDER: 'sqlite', OR3_ADMIN_DATA_DIR: join('a', 'admin'),
    });
    expect(new Set([first, second].flatMap(p => [p.OR3_BASIC_AUTH_JWT_SECRET, p.OR3_BASIC_AUTH_REFRESH_SECRET])).size).toBe(4);
    expect(first).not.toHaveProperty('PATH');
    expect(openRouterKey('')).toEqual({ OPENROUTER_API_KEY: '', OR3_OPENROUTER_API_KEY: '', NUXT_OPENROUTER_API_KEY: '' });
});

it('forwards only vault settings and closes the original owner', async () => {
    const close = vi.fn();
    mocks.secrets.mockResolvedValueOnce({ close, env: { NUXT_SECRETS_NAMESPACE: 'test', OR3_OPENAI_API_KEY: 'unrelated' } });
    const vault = await openFixtureVault('fixture');
    expect(vault.env).toEqual({ NUXT_SECRETS_NAMESPACE: 'test' });
    await vault.close();
    expect(close).toHaveBeenCalledOnce();
});

it('preserves CLI, argument order, explicit environment and nonzero exit status', async () => {
    const spawn = vi.fn((_command: string[], _options: unknown) => ({ exited: Promise.resolve(7) }));
    vi.stubGlobal('Bun', { spawn });
    const args = ['journey.spec.ts', '--workers=1', '--grep', 'two words', '-j2'];
    for (const [cli, prefix] of [[undefined, ['bunx', 'playwright']], ['node', ['node', 'node_modules/@playwright/test/cli.js']],
        ['bun-exec', [process.execPath, 'x', 'playwright']]] as const) {
        const env = { PW_PORT: '3117' };
        expect(await spawnPlaywright(args, env, { cli, cwd: 'fixture' }).exited).toBe(7);
        expect(spawn).toHaveBeenLastCalledWith([...prefix, 'test', ...args], { cwd: 'fixture', env, stdout: 'inherit', stderr: 'inherit' });
    }
});

it('keeps admin signal errors distinct from plugin browser failure codes', async () => {
    const child = new EventEmitter();
    mocks.spawn.mockReturnValue(child);
    const admin = runPlaywrightChild([], '.', {}, 'reject');
    const plugin = runPlaywrightChild([], '.', {}, 'fail');
    child.emit('exit', null, 'SIGINT');
    await expect(admin).rejects.toThrow('Playwright terminated by SIGINT');
    await expect(plugin).resolves.toBe(1);
});

it('forces an unresponsive dev server only after its grace period and awaits exit', async () => {
    vi.useFakeTimers();
    const { promise: exited, resolve } = Promise.withResolvers<number>();
    const kill = vi.fn();
    const done = vi.fn();
    const stopped = stopDevServer({ kill, exited }).then(done);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(done).not.toHaveBeenCalled();
    resolve(1);
    await stopped;
    await stopDevServer({ kill, exited });
    expect(vi.getTimerCount()).toBe(0);
});
