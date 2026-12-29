import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { useAgentSearchPath } from '../catalog/agent-path.ts';
import { findExecutable } from '../catalog/executables.ts';
import { managedBinDir } from '../catalog/managed.ts';
import { createInstallers, createOpenClawInstaller, type InstallerOptions, type Installers } from '../install/index.ts';
import { macAppLauncher } from '../install/open-app.ts';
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
    private readonly options: InstallerOptions;
    private readonly gateways = new Map<string, Installers['openclaw']>();
    private readonly closeApps?: () => Promise<void>;
    readonly canOpenApp?: ReturnType<typeof macAppLauncher>['canOpenApp'];
    readonly openApp?: ReturnType<typeof macAppLauncher>['openApp'];
    constructor(store: JournalStore, installers: Installers, options: InstallerOptions) {
        super({ store });
        this.installers = installers;
        this.options = options;
        this.gateways.set('default', installers.openclaw);
        if (process.platform === 'darwin') {
            const launcher = macAppLauncher(options);
            this.closeApps = launcher.close;
            this.canOpenApp = launcher.canOpenApp;
            this.openApp = launcher.openApp;
        }
    }
    override async detectCatalog(mode?: 'state' | 'rescan') {
        const cards = await super.detectCatalog(mode);
        // The Mac installer owns the default profile. Its agents share one plugin.
        const candidates = cards.filter(card => card.agentKey === 'openclaw' && card.status === 'ready' &&
            (card.profileId === 'default' || card.profileId.startsWith('default/')));
        if (candidates.length && this.installers.openclaw.pluginUpdateAvailable()) {
            const bindings = this.store.listBindings(this.ownerId);
            const card = candidates.find(c => bindings.some(b => b.agentKey === 'openclaw' &&
                b.profileId === c.profileId && b.status !== 'disconnected')) ?? candidates[0]!;
            card.recoveryAction = {
                kind: 'update', label: 'Update plugin', requiresConfirmation: true,
                instructions: 'Update the OR3 plugin in OpenClaw.',
            };
        }
        return cards;
    }
    override async close() {
        await Promise.all([this.closeApps?.(), super.close(), ...Array.from(this.gateways.values(), g => g.close())]);
    }
    private async checked<T>({ agentKey: key, profileId }: Pick<ConnectionRequest, 'agentKey' | 'profileId'>, connect: () => Promise<T>) {
        const managed =
            key === 'codex' &&
            findExecutable('codex-acp', process.env.PATH ?? '') ===
                join(managedBinDir(homedir()), 'codex-acp');
        let connected: T;
        try {
            // ACP launches its own process on connect. Channel agents share one gateway per profile.
            if (key === 'openclaw') {
                const profile = profileId.split('/')[0];
                let gateway = this.gateways.get(profile);
                if (!gateway) {
                    gateway = createOpenClawInstaller(this.options, { profileId: profile });
                    this.gateways.set(profile, gateway);
                }
                await gateway.ensureGateway(profileId);
            }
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
        return this.checked(input, () => super.connect(input));
    }
    override reconnectBinding(id: string) {
        return this.checked(this.store.getBinding(this.ownerId, id), () =>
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
        const mac = process.platform === 'darwin' && process.arch === 'arm64';
        const native = mac && (major > 25 || (major === 25 && minor >= 2));
        const options: InstallerOptions = {
            installOpenClawApp: native,
            openClawRuntimeLock: mac && !native ? join(root, 'openclaw-runtime-lock.json') : undefined,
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
        };
        const installers = createInstallers(options);
        await installers.recover();
        const api = new AgentApi({
            store,
            runtime: new DesktopRuntime(store, installers, options),
            installers: installers.all,
            link: remote?.link,
        });
        let close: (() => Promise<void>) | undefined;
        try {
            await api.start({ recoverBindings: true, backgroundRecovery: true });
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
