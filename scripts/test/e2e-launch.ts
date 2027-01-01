import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

// Close the probe before returning. An explicitly assigned port must never fall back.
export async function reservePort(requested = 0): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(requested, '127.0.0.1', resolve);
    });
    const address = server.address();
    await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
    if (!address || typeof address === 'string' || !address.port) throw new Error('Could not reserve a Playwright port');
    return address.port;
}

// Preserve each profile's complete argument order, including forwarded overrides.
export function spawnPlaywright(args: string[], env: Record<string, string | undefined>, { cli, ...options }: {
    cwd?: string; cli?: 'node' | 'bun-exec';
} = {}) {
    const command = cli === 'node' ? ['node', 'node_modules/@playwright/test/cli.js']
        : cli === 'bun-exec' ? [process.execPath, 'x', 'playwright'] : ['bunx', 'playwright'];
    return Bun.spawn([...command, 'test', ...args], { ...options, env, stdout: 'inherit', stderr: 'inherit' });
}

// The Node child_process launchers also inherit stdin and have distinct signal policies.
export function runPlaywrightChild(args: string[], cwd: string, env: NodeJS.ProcessEnv, onSignal: 'reject' | 'fail') {
    const child = spawn('bunx', ['playwright', 'test', ...args], { cwd, env, stdio: 'inherit' });
    return new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            if (signal && onSignal === 'reject') reject(new Error(`Playwright terminated by ${signal}`));
            else resolve(code ?? 1);
        });
    });
}

export async function stopDevServer(server: Pick<Bun.Subprocess, 'kill' | 'exited'>) {
    server.kill('SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const ended = await Promise.race([server.exited.then(() => true), new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), 30_000);
        })]);
        if (!ended) { server.kill('SIGKILL'); await server.exited; }
    } finally { clearTimeout(timer); }
}
