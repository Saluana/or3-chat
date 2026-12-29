import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { useAgentSearchPath } from '../catalog/agent-path.ts';
import { findExecutable } from '../catalog/executables.ts';
import { managedBinDir } from '../catalog/managed.ts';
import { createInstallers, type Installers } from '../install/index.ts';
import { ConnectorRuntime } from '../runtime/connector-runtime.ts';
import type { RemoteHost } from '../remote/index.ts';
import { AgentApi } from '../server/agent-api.ts';
import type { ConnectionRequest } from '../server/runtime.ts';
import { JournalStore } from '../storage/index.ts';
import { LOCAL_OWNER_ID } from '../trust/index.ts';
import { markFormat, prepareData } from './data.ts';
import { listenDesktop } from './socket.ts';

class DesktopRuntime extends ConnectorRuntime {
    private readonly installers: Installers;
    constructor(store: JournalStore, installers: Installers) {
        super({ store });
        this.installers = installers;
    }
    private async checked<T>(key: string, connect: () => Promise<T>) {
        const managed =
            key === 'codex' &&
            findExecutable('codex-acp', process.env.PATH ?? '') ===
                join(managedBinDir(homedir()), 'codex-acp');
        let connected: T;
        try {
            connected = await connect();
        } catch (error) {
            if (
                managed &&
                error instanceof Error &&
                !['needs_auth', 'stale_authority'].includes(error.message)
            )
                await this.installers.codex.rollback();
            throw error;
        }
        if (managed) await this.installers.codex.confirmWorking().catch(() => {});
        return connected;
    }
    override connect(input: ConnectionRequest) {
        return this.checked(input.agentKey, () => super.connect(input));
    }
    override reconnectBinding(id: string) {
        return this.checked(this.store.getBinding(this.ownerId, id).agentKey, () =>
            super.reconnectBinding(id),
        );
    }
}

async function openLink(link: string) {
    const url = new URL(link);
    if (url.protocol !== 'https:' || url.username || url.password) throw Error('invalid_link');
    const child = spawn('/usr/bin/open', [url.href], { stdio: 'ignore' });
    await once(child, 'exit');
    if (child.exitCode !== 0) throw Error('open_failed');
}

// The parent keeps stdin open throughout our lifetime. Neither the one-time key nor
// chat traffic appears in process arguments, the environment or launch logs.
export async function runDesktop(dir: string, remote?: RemoteHost) {
    const previous = process.cwd();
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => {
        stop = resolve;
    });
    process.stdin.once('end', stop).once('error', stop);
    process.once('SIGTERM', stop).once('SIGINT', stop);
    const child = process.stdin;
    child.resume();
    const key = await Promise.race([
        once(child, 'data').then(([data]) => String(data).trim()),
        stopped.then(() => ''),
    ]);
    if (!/^[0-9a-f]{64}$/.test(key)) throw Error('invalid_parent');
    process.umask(0o077);
    const pid = prepareData(dir);
    if (pid) {
        process.stdout.write(
            JSON.stringify({
                kind: 'take_over',
                id: String(pid),
                title: 'Let OR3 take over?',
                message: 'The one running in Terminal stops. Your chats and agents stay as they are.',
                confirm: 'Take over',
                cancel: 'Cancel',
            }) + '\n',
        );
        child.pause();
        return;
    }
    const store = new JournalStore({ dataDir: dir });
    try {
        store.claimForeground();
        markFormat(dir);
        process.chdir(dir);
        await useAgentSearchPath(process.env);
        const root = dirname(dirname(process.execPath));
        // This OpenClaw release requires Apple silicon and macOS 26.2 (Darwin 25.2).
        const [major, minor] = release().split('.').map(Number);
        const installers = createInstallers({
            installOpenClawApp: process.platform === 'darwin' && process.arch === 'arm64' &&
                (major > 25 || (major === 25 && minor >= 2)),
            npmCliPath: join(root, 'npm', 'bin', 'npm-cli.js'),
            openclawPackageDir: join(root, 'openclaw-or3'),
            openLink,
            isAgentRunning: (key) =>
                store
                    .listBindings(LOCAL_OWNER_ID)
                    .some((binding) => binding.agentKey === key && binding.status === 'connected'),
            onChanged: async () => {
                await useAgentSearchPath(process.env);
            },
        });
        await installers.recover();
        const api = new AgentApi({
            store,
            runtime: new DesktopRuntime(store, installers),
            installers: installers.all,
            link: remote?.link,
        });
        let close: (() => Promise<void>) | undefined;
        try {
            await api.start({ recoverBindings: true });
            await remote?.start();
            close = await listenDesktop(api, key, stop, remote);
            process.stdout.write('ready\n');
            await stopped;
        } finally {
            api.beginClose();
            await close?.();
            try {
                await remote?.stop();
            } finally {
                await api.close();
            }
        }
    } finally {
        store.close();
        process.chdir(previous);
        child.pause();
    }
}
