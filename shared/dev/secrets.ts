import { vaultRuntime } from './vault-runtime';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { createClient as ClientFactory } from '@or3/secrets/client';
import { AdvisoryPluginOperationLock } from '../../server/admin/plugins/package-operation-lock';
import { writeEnvFileDetailed } from '../../server/admin/config/env-file';

const execute = promisify(execFile);
const prefix = 'NUXT_SECRETS_';
const fields = ['SOCKET_PATH', 'TOKEN_FILE', 'NAMESPACE', 'VAULT_ID', 'SERVICE_UID'] as const;
type Settings = Record<typeof fields[number] | 'PROVIDER', string>;
type Mode = 'auto' | 'manual' | 'disable';
type Owner = { env: NodeJS.ProcessEnv; close: () => Promise<void> };
type SetupOptions = { envFile?: string; mode?: Mode; signal?: AbortSignal; custodyRoot?: string };
const noop = async () => {};
const setupRequired = 'Secrets setup required. After updating, run bun install. Run bun run setup:secrets in a terminal (automatic local vault, manual attachment, or explicit instance-billing-only mode).';

async function optionalRead(path: string): Promise<string | undefined> {
    try { return await readFile(path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function privateDirectory(path: string) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
        throw new Error(`Unsafe local vault directory: ${path}. Preserve existing custody and correct its ownership/permissions.`);
    }
}
function environmentSettings(config: Partial<Settings>): Record<string, string> {
    return Object.fromEntries(Object.entries(config).map(([key, value]) => [prefix + key, value]));
}
function settings(env: NodeJS.ProcessEnv): Settings {
    return Object.fromEntries(['PROVIDER', ...fields].map(key => [key, env[prefix + key] ?? ''])) as Settings;
}
function validate(config: Settings) {
    if (!isAbsolute(config.SOCKET_PATH) || !isAbsolute(config.TOKEN_FILE) || !config.NAMESPACE.trim()
        || !/^[a-f0-9]{32}$/.test(config.VAULT_ID) || !/^\d+$/.test(config.SERVICE_UID)
        || !Number.isSafeInteger(Number(config.SERVICE_UID)) || Number(config.SERVICE_UID) > 4294967295) {
        throw new Error(`${setupRequired} Socket/token paths must be absolute; namespace, the initialized vault ID and the numeric vault service UID are required.`);
    }
}
function clientFor(createClient: typeof ClientFactory, config: Settings, operatorFile?: string) {
    validate(config);
    return createClient({ socketPath: config.SOCKET_PATH, tokenFile: operatorFile ?? config.TOKEN_FILE,
        vaultId: config.VAULT_ID, serviceUid: Number(config.SERVICE_UID), timeoutMs: 5_000 });
}

async function verify(createClient: typeof ClientFactory, config: Settings) {
    const client = clientFor(createClient, config);
    await client.status();
    // A valid token for a different namespace must not pass manual setup.
    await client.list({ scope: { namespace: config.NAMESPACE, ownerUserId: '@or3-startup', workspaceId: '@or3-startup', consumerId: '@or3-startup' }, limit: 1 });
}

/** Only a refused connection proves staleness; auth failures and timeouts do not. */
async function recoverStaleSocket(socketPath: string): Promise<void> {
    let before;
    try { before = await lstat(socketPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!before.isSocket() || before.uid !== process.getuid?.() || (before.mode & 0o777) !== 0o600) {
        throw new Error('Unsafe local vault socket. Existing path and custody were preserved.');
    }
    // Bun 1.3 reports ENOENT for refused Unix connections. Use the required
    // Node runtime to distinguish a stale endpoint from an ambiguous failure.
    const probe = await execute('node', ['-e', `
        const connection = require('node:net').createConnection({ path: process.argv[1] });
        connection.setTimeout(3000, () => { console.log('ETIMEDOUT'); connection.destroy(); });
        connection.once('connect', () => { console.log('reachable'); connection.destroy(); });
        connection.once('error', error => console.log(error.code));
    `, socketPath], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeout: 5_000, maxBuffer: 1024 });
    if (probe.stdout.trim() !== 'ECONNREFUSED') {
        throw new Error(`Local vault socket is reachable or its staleness cannot be proven (${probe.stdout.trim()}). Check its identity/token; existing socket was preserved.`);
    }
    const current = await lstat(socketPath);
    if (current.dev !== before.dev || current.ino !== before.ino || !current.isSocket()
        || current.uid !== before.uid || current.mode !== before.mode) {
        throw new Error('Local vault socket changed during recovery; existing path was preserved.');
    }
    // The launcher lock fences other source launchers through bind and readiness.
    await rm(socketPath);
    console.log('Recovered stale local vault socket; vault data and keys preserved.');
}

// Existing profiles may already refer to the checkout-owned automatic vault.
// Keep its original lifecycle and lock; never silently migrate its custody.
async function custodyRoot(projectRoot: string, env: NodeJS.ProcessEnv, options: SetupOptions): Promise<string> {
    const root = await realpath(projectRoot);
    if (!options.custodyRoot || env.NUXT_SECRETS_TOKEN_FILE === join(root, '.or3/secrets/service.token')) return root;
    return realpath(options.custodyRoot);
}

function launcherLock(socketDirectory: string) {
    const lock = new AdvisoryPluginOperationLock(socketDirectory, undefined, true);
    return (signal?: AbortSignal) => lock.acquire('launcher', { requireDeadOwner: true, signal });
}

/** Source launch boundary. Never runs during Nuxt builds or from a web request. */
export async function prepareSourceSecrets(
    projectRoot: string,
    environment: NodeJS.ProcessEnv,
    options: SetupOptions = {},
): Promise<Owner> {
    try {
        options.signal?.throwIfAborted();
        const selected = environment.NUXT_SECRETS_PROVIDER ?? (environment.SSR_AUTH_ENABLED === 'true' ? 'or3-secrets' : '');
        if (environment.NODE_ENV === 'production' || (!options.mode && selected !== 'or3-secrets') || options.mode === 'manual' || options.mode === 'disable'
            || (!options.mode && fields.some(field => !environment[prefix + field]))
            || process.getuid?.() === undefined) return await prepareSourceSecretsLocked(projectRoot, environment, options);
        const root = await custodyRoot(projectRoot, environment, options);
        const socketDirectory = join(await realpath(tmpdir()), `or3-vault-${process.getuid()}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`);
        await privateDirectory(socketDirectory);
        // Reuse the process-owned repository lock: a live owner is never displaced
        // by age, and a dead launcher's lease can be recovered on the next launch.
        const acquire = launcherLock(socketDirectory);
        const lease = await acquire(options.signal);
        try {
            const owner = await prepareSourceSecretsLocked(projectRoot, environment, options);
            if (owner.close === noop) return owner;
            let closing: Promise<void> | undefined;
            return { env: owner.env, close: () => closing ??= (async () => {
                const shutdownLease = await acquire();
                try { await owner.close(); } finally { await shutdownLease.release(); }
            })() };
        } finally { await lease.release(); }
    } catch (error) {
        // readline and the lock report their own abort errors; preserve the
        // caller's reason so an intentional launcher interruption exits cleanly.
        options.signal?.throwIfAborted();
        throw error;
    }
}

async function prepareSourceSecretsLocked(
    projectRoot: string,
    environment: NodeJS.ProcessEnv,
    options: SetupOptions,
): Promise<Owner> {
    options.signal?.throwIfAborted();
    const env = { ...environment };
    const selected = env.NUXT_SECRETS_PROVIDER ?? (env.SSR_AUTH_ENABLED === 'true' ? 'or3-secrets' : '');
    if (!options.mode && selected !== 'or3-secrets') return { env, close: noop };
    const root = await realpath(projectRoot);
    const envFile = resolve(root, options.envFile ?? '.env');
    const expectedContent = await optionalRead(envFile) ?? '';
    let config = { ...settings(env), PROVIDER: 'or3-secrets' };
    let mode = options.mode;
    const complete = fields.every(field => config[field] !== '');
    if (!mode && !complete) {
        if (!process.stdin.isTTY || !process.stdout.isTTY || (env.CI && env.CI !== 'false')) throw new Error(setupRequired);
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
            console.log('\nOR3 needs a secret store before starting. Existing vault data will be preserved.');
            console.log('1. Automatically create/use a local development vault (same OS user)');
            console.log('2. Manually attach an existing vault service');
            console.log('3. Instance billing only (personal keys, OAuth and remembered plugin secrets unavailable)');
            const answer = (await prompt.question('Choose 1, 2 or 3; Enter cancels: ', { signal: options.signal })).trim();
            mode = new Map<string, Mode>([['1', 'auto'], ['2', 'manual'], ['3', 'disable']]).get(answer);
            if (!mode) throw new Error(setupRequired);
        } finally { prompt.close(); }
        // Do not hold the launch/shutdown lock while waiting for a human choice.
        return prepareSourceSecrets(root, environment, { ...options, mode });
    }
    const persist = async (value: Settings | { PROVIDER: string }) => {
        const updates = environmentSettings(value);
        await writeEnvFileDetailed(updates, { envFile, expectedContent, createBackup: true });
        Object.assign(env, updates);
    };
    if (mode === 'disable') {
        await persist({ PROVIDER: '' });
        console.log('Personal secret storage disabled explicitly; instance billing remains available.');
        return { env, close: noop };
    }

    let clientEntry: string;
    try { clientEntry = createRequire(join(root, 'package.json')).resolve('@or3/secrets/client'); }
    catch { throw new Error('The selected @or3/secrets package is missing. Run bun install after updating, then bun run setup:secrets.'); }
    const { createClient } = await import(pathToFileURL(clientEntry).href) as { createClient: typeof ClientFactory };
    if (mode === 'manual' && process.stdin.isTTY && process.stdout.isTTY) {
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
            for (const field of fields) {
                const answer = (await prompt.question(`${prefix + field}${config[field] ? ` [${config[field]}]` : ''}: `, { signal: options.signal })).trim();
                config[field] = answer || config[field];
            }
        } finally { prompt.close(); }
    }

    const production = env.NODE_ENV === 'production';
    const callerUid = process.geteuid?.();
    if (production && (mode === 'auto' || callerUid === undefined || callerUid === 0 || Number(config.SERVICE_UID) === callerUid)) {
        throw new Error('Production requires a non-root application user and a separately provisioned vault with a different service UID. Use bun run setup:secrets --manual.');
    }
    const vaultRoot = await custodyRoot(root, environment, options);
    const directory = join(vaultRoot, '.or3/secrets');
    const stateFile = join(directory, 'launch.json');
    let state: Settings | undefined;
    const existingState = !production && (mode === 'auto' || (!mode && config.TOKEN_FILE === join(directory, 'service.token')))
        ? await optionalRead(stateFile) : undefined;
    if (existingState !== undefined) {
        await privateDirectory(directory);
        state = JSON.parse(existingState) as Settings;
        validate(state);
    }
    if (mode === 'auto') {
        if (process.platform === 'win32' || process.getuid?.() === undefined) throw new Error('Local vault setup requires macOS or Linux. Use the managed Docker installation.');
        // Partial external settings must never be replaced by a fresh local vault.
        if (state
            ? fields.some(field => config[field] && config[field] !== state![field])
            : fields.some(field => field !== 'NAMESPACE' && config[field])) {
            throw new Error('Existing vault settings differ from local custody. Use manual attachment; no settings or keys were replaced.');
        }
        if (!state) {
            // Check the provider's qualified runtime before creating the custody lock directory.
            await execute(vaultRuntime(), ['--config=/dev/null', '--no-env-file', join(dirname(clientEntry), 'cli.js'), 'init', '--help'],
                { env: { PATH: env.PATH, HOME: env.HOME }, timeout: 10_000, maxBuffer: 64 * 1024 });
            await mkdir(join(vaultRoot, '.or3'), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
            // Exclusive creation is the initialization lock. An incomplete directory is never reset.
            try { await mkdir(directory, { mode: 0o700 }); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Local vault custody already exists but is incomplete. Preserve .or3/secrets; restore its matching configuration/key instead of regenerating it.');
                throw error;
            }
            const socketDir = join(await realpath(tmpdir()), `or3-vault-${process.getuid!()}-${createHash('sha256').update(vaultRoot).digest('hex').slice(0, 16)}`);
            await privateDirectory(socketDir);
            const result = await execute(vaultRuntime(), ['--config=/dev/null', '--no-env-file', join(dirname(clientEntry), 'cli.js'), 'init',
                '--vault-dir', join(directory, 'vault'), '--key-file', join(directory, 'master.key'), '--operator-file', join(directory, 'operator.token')],
            { env: { PATH: env.PATH, HOME: env.HOME }, timeout: 30_000, maxBuffer: 64 * 1024 });
            state = { PROVIDER: 'or3-secrets', SOCKET_PATH: join(socketDir, 'api.sock'), TOKEN_FILE: join(directory, 'service.token'),
                NAMESPACE: config.NAMESPACE || 'or3', VAULT_ID: (JSON.parse(result.stdout) as { vaultId: string }).vaultId, SERVICE_UID: String(process.getuid!()) };
            validate(state);
            await writeFile(stateFile, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' });
        }
        config = state;
    }
    validate(config);
    const owned = mode !== 'manual' && state && ['PROVIDER', ...fields].every(field => config[field as keyof Settings] === state![field as keyof Settings]);
    if (!owned) {
        try { await verify(createClient, config); }
        catch (error) { throw new Error(`Cannot connect to the configured vault (${error instanceof Error ? error.message : 'unavailable'}). Verify the service, pinned UID/ID and token. Run bun run setup:secrets --manual; existing custody was preserved.`); }
        if (mode) await persist(config);
        return { env, close: noop };
    }
    await privateDirectory(directory);
    await privateDirectory(dirname(config.SOCKET_PATH));
    // A live vault may belong to another launcher. Validate it; never kill or unlink it.
    try {
        await verify(createClient, config);
        if (mode) await persist(config);
        return { env: { ...env, ...environmentSettings(config) }, close: noop };
    } catch { /* A token/identity failure alone never authorizes removing a socket. */ }
    await recoverStaleSocket(config.SOCKET_PATH);
    const child = spawn(vaultRuntime(), ['--config=/dev/null', '--no-env-file', join(dirname(clientEntry), 'cli.js'), 'serve', '--vault-dir', join(directory, 'vault'),
        '--key-file', join(directory, 'master.key'), '--socket', config.SOCKET_PATH],
    { env: { PATH: env.PATH, HOME: env.HOME }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
    let closing = false;
    const exited = new Promise<void>(resolveExit => child.once('close', () => resolveExit()));
    const exitCleanup = () => { child.kill('SIGTERM'); };
    process.once('exit', exitCleanup);
    let renewal: ReturnType<typeof setInterval> | undefined;
    let closePromise: Promise<void> | undefined;
    const close = () => closePromise ??= (async () => {
        closing = true;
        clearInterval(renewal);
        process.off('exit', exitCleanup);
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
        try { await exited; } finally { clearTimeout(force); }
    })();
    try {
        await new Promise<void>((resolveReady, reject) => {
            let output = '';
            const timer = setTimeout(() => finish(new Error('Local vault startup timed out.')), 10_000);
            const finish = (error?: Error) => { clearTimeout(timer); child.stdout.off('data', data); child.off('error', fail); child.off('close', stopped); error ? reject(error) : resolveReady(); };
            const data = (chunk: Buffer) => {
                output += String(chunk);
                if (output.length > 8192) return finish(new Error('Unexpected local vault output.'));
                if (!output.includes('\n')) return;
                try { if (JSON.parse(output.split('\n')[0]!).ready) finish(); else finish(new Error('Local vault was not ready.')); }
                catch { finish(new Error('Invalid local vault readiness response.')); }
            };
            const fail = (error: Error) => finish(error);
            const stopped = () => finish(new Error(`Local vault failed to start. ${stderr.trim()} Preserve custody; do not delete or regenerate the key.`));
            child.stdout.on('data', data); child.once('error', fail); child.once('close', stopped);
        });
        const operator = clientFor(createClient, config, join(directory, 'operator.token'));
        const renew = async () => {
            const temporary = join(directory, 'service-renewal.token');
            // Older launchers staged each issuance under a fresh UUID.
            const staged = (await readdir(directory))
                .filter(name => name === 'service-renewal.token' || /^service-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name))
                .map(name => join(directory, name));
            const priorIds = new Set<string>();
            for (const path of [config.TOKEN_FILE, ...staged]) {
                const stat = await lstat(path).catch(error => {
                    if (path === config.TOKEN_FILE && error.code === 'ENOENT') return undefined;
                    throw error;
                });
                if (!stat) continue;
                if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 256) throw new Error('Unsafe local service token file.');
                const current = await readFile(path, 'utf8');
                if (path !== config.TOKEN_FILE && current === '') continue;
                const id = /^ors1\.([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/.exec(current.trim())?.[1];
                if (!id) throw new Error('Invalid local service token file.');
                priorIds.add(id);
            }
            for (const id of priorIds) await operator.revokeToken(id);
            for (const path of staged) await rm(path);
            const issued = await operator.issueToken({ kind: 'service', namespace: config.NAMESPACE, capabilities: ['metadata', 'read', 'write', 'delete'], expiresInSeconds: 7 * 86400 });
            try {
                await writeFile(temporary, issued.token + '\n', { mode: 0o600, flag: 'wx' });
                await clientFor(createClient, { ...config, TOKEN_FILE: temporary }).status();
                await rename(temporary, config.TOKEN_FILE);
            } catch (error) {
                await operator.revokeToken(issued.meta.id);
                throw error;
            }
        };
        await renew();
        await verify(createClient, config);
        if (mode) await persist(config);
        Object.assign(env, environmentSettings(config));
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Local vault exited during startup.');
        const acquire = launcherLock(dirname(config.SOCKET_PATH));
        const renewWhileRunning = async () => {
            // Fence renewal against another launch or shutdown, including a successor after a crash.
            const lease = await acquire();
            try {
                if (!closing && child.exitCode === null && child.signalCode === null) await renew();
            } finally { await lease.release(); }
        };
        renewal = setInterval(() => { void renewWhileRunning().catch(() => {
            clearInterval(renewal);
            console.error('Local vault token renewal failed. Stopping the vault; restart the source launcher to recheck custody.');
            child.kill('SIGTERM');
        }); }, 86400_000);
        renewal.unref();
        child.once('exit', () => {
            clearInterval(renewal);
            if (!closing) console.error('Local secret vault stopped unexpectedly. Personal secret operations fail closed; restart the source launcher.');
        });
        console.log('Local development vault ready. Keep .or3/secrets backed up; do not delete its master key.');
        return { env, close };
    } catch (error) { await close(); throw error; }
}
