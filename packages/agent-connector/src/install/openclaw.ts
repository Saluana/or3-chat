/**
 * OR3's plugin in an OpenClaw the person already has, added with OpenClaw's own commands. The settings
 * file is backed up first. On Macs without OpenClaw, use the official app or a private runtime.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { InstallError } from '../../../agent-link/src/contract/index.ts';
import type { AgentInstaller, InstallPlan } from '../../../agent-link/src/contract/index.ts';
import { localChannelReady } from '../adapters/channel/local-channel-peer.ts';
import { compareVersions, hasOpenClawChannel } from '../catalog/detector.ts';
import { nodeFsProbe } from '../catalog/executables.ts';
import { managedStateFile, readManagedState } from '../catalog/managed.ts';
import { OPENCLAW_PLUGIN_PACKAGE, PROFILE_ID_PATTERN, REVIEWED_VERSIONS } from '../catalog/reviewed-catalog.ts';
import { removeTree, writeFileAtomic, writeState } from './files.ts';
import { installMacApp, openClawApp, OPENCLAW_DMG } from './openclaw-mac.ts';
import { dashboardUrl, installRuntime, openSetup, setupUrl } from './openclaw-runtime.ts';
import { runProgram, type RunResult } from './process.ts';
import {
    childEnv,
    exclusive,
    findOwnProgram,
    installContext,
    installFailure,
    SENTENCES,
    type InstallerOptions,
} from './shared.ts';

/** The plugin the app ships. */
export const OR3_OPENCLAW_VERSION = '0.1.1';
export const OPENCLAW_DOWNLOAD_PAGE = 'https://docs.openclaw.ai/install';
const PLUGIN_ID = 'or3-runs';
const DEFAULT_GATEWAY_PORT = 18789;
const RESTART_NOTE = 'OpenClaw restarts.';
const RESTART_IF_RUNNING_NOTE = 'If OpenClaw is running, it restarts.';

export interface OpenClawOptions {
    profileId?: string;
    /** How often to look for OpenClaw while its own installer runs. */
    pollMs?: number;
    handOverTimeoutMs?: number;
    /** Replaced by an isolated browser in tests. */
    openSetup?: typeof openSetup;
}

export interface OpenClawInstaller extends AgentInstaller {
    pluginUpdateAvailable(): boolean;
    ensureGateway(selection: string): Promise<void>;
    openDashboard(signal: AbortSignal, requireCurrent: () => void): Promise<void>;
    close(): Promise<void>;
    remove(): Promise<void>;
    /** Undo an install that a crash cut short. Call once at startup. */
    recover(): Promise<void>;
}

interface OpenClawState {
    /** Set while an install is under way. */
    pending?: { backup: string; configPath: string; hadPlugin: boolean; lastHash: string; pluginBackup?: string; /** Someone else changed the settings meanwhile, so the backup must not go back over them. */ edited?: true };
    /** OR3 put the plugin there, so removing OR3 takes it out again. */
    added?: boolean;
    backup?: string;
    configPath?: string;
    /** The settings as OR3 left them. Unchanged means the backup can go back byte for byte. */
    installedHash?: string;
}

const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => (done(), reject(signal.reason));
        const timer = setTimeout(() => (done(), resolve()), ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });

/** Put a backup back, keeping the file's permissions and, for settings linked from elsewhere, the link. */
function restoreFile(file: string, backup: string): void {
    const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
    const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
    writeFileAtomic(target, fs.readFileSync(backup), mode);
    fs.chmodSync(target, mode);
}

const fileHash = (file: string): string => {
    try {
        return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
        return 'missing';
    }
};

function listening(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const answer = (value: boolean) => (socket.destroy(), resolve(value));
        socket.setTimeout(1000, () => answer(false));
        socket.once('connect', () => answer(true));
        socket.once('error', () => answer(false));
    });
}

export function createOpenClawInstaller(options: InstallerOptions = {}, openclaw: OpenClawOptions = {}): OpenClawInstaller {
    const context = installContext(options);
    const profile = openclaw.profileId ?? 'default';
    if (!PROFILE_ID_PATTERN.test(profile)) throw new InstallError('That OpenClaw profile name can’t be used.');
    const named = profile !== 'default';
    const { env, homeDir } = context;
    const stateDir = named
        ? path.join(homeDir, `.openclaw-${profile}`)
        : env.OPENCLAW_STATE_DIR || path.join(env.OPENCLAW_HOME || homeDir, '.openclaw');
    const configPath = (!named && env.OPENCLAW_CONFIG_PATH) || path.join(stateDir, 'openclaw.json');
    const root = path.join(context.agentsDir, 'openclaw');

    const pendingSetup = path.join(root, 'setup-pending');
    const managedProgram = path.join(root, 'bin', 'openclaw');
    const privateRuntime = !!options.openClawRuntimeLock ||
        (options.installOpenClawApp && fs.existsSync(path.join(root, 'runtime', 'node_modules/openclaw/openclaw.mjs')));
    const runtime = !named && privateRuntime;
    const state = () => readManagedState<OpenClawState>(homeDir, 'openclaw') ?? {};
    const save = (next: OpenClawState) => writeState(managedStateFile(homeDir, 'openclaw'), next);

    async function cli(args: string[], signal?: AbortSignal, timeoutMs = 180_000): Promise<RunResult> {
        const program = findOwnProgram(context, 'openclaw');
        if (!program) throw new InstallError(SENTENCES.changed);
        const extra: Record<string, string> = {};
        for (const name of ['OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_GATEWAY_PORT']) {
            if (!named && env[name] !== undefined) extra[name] = env[name]!;
        }
        const child = childEnv(context, extra);
        // Its own Node usually sits beside it, and that is the one it was installed for.
        child.PATH = [path.dirname(program), child.PATH].join(path.delimiter);
        const managed = privateRuntime && program === managedProgram;
        if (managed) {
            // Browser setup invokes npm for provider helpers. Finder has no npm on PATH.
            const tools = path.join(root, 'runtime', 'tools');
            const npm = path.join(tools, 'npm');
            if (!fs.existsSync(npm)) {
                fs.mkdirSync(tools, { recursive: true, mode: 0o700 });
                fs.symlinkSync('../node_modules/npm/bin/npm-cli.js', npm);
            }
            child.PATH = [path.dirname(context.nodePath), tools, child.PATH].join(path.delimiter);
        }
        const argv = named ? ['--profile', profile, ...args] : args;
        if (managed) argv.unshift(program);
        return runProgram(managed ? context.nodePath : program, argv, {
            cwd: homeDir,
            env: child,
            signal,
            timeoutMs,
        });
    }

    async function required(args: string[], signal: AbortSignal): Promise<RunResult> {
        const result = await cli(args, signal);
        if (result.code !== 0) throw installFailure(new Error(result.stderr || result.stdout));
        return result;
    }

    const pluginDir = path.join(stateDir, 'extensions', PLUGIN_ID);

    /** The OR3 plugin in this profile, when it is one OpenClaw copied in. */
    function installedPluginVersion(): string | undefined {
        try {
            if (!fs.lstatSync(pluginDir).isDirectory()) return undefined;
            const file = path.join(pluginDir, 'package.json');
            const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string };
            return pkg.name === OPENCLAW_PLUGIN_PACKAGE && typeof pkg.version === 'string' &&
                /^\d+\.\d+\.\d+$/.test(pkg.version) ? pkg.version : undefined;
        } catch {
            return undefined;
        }
    }

    function pluginUpdateAvailable() {
        const version = installedPluginVersion();
        return !!version && compareVersions(version, OR3_OPENCLAW_VERSION) < 0;
    }

    function gatewayPort() {
        let port = named ? 0 : Number(env.OPENCLAW_GATEWAY_PORT);
        try {
            port ||= Number(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway?.port);
        } catch {
            // No settings, or settings with comments: the usual port.
        }
        return Number.isInteger(port) && port > 0 && port < 65_536 ? port : DEFAULT_GATEWAY_PORT;
    }

    async function showDashboard(signal: AbortSignal, address: typeof dashboardUrl, requireCurrent?: () => void) {
        const dashboard = await cli(['dashboard', '--json', '--browser-only'], signal);
        if (dashboard.code !== 0) throw new InstallError('OpenClaw couldn’t open your browser. Try again.');
        const url = address(dashboard.stdout, gatewayPort());
        requireCurrent?.();
        await (openclaw.openSetup ?? openSetup)(context, url, signal);
    }

    const gatewayRunning = () => listening(gatewayPort());
    let gateway: { controller: AbortController; done: Promise<void> } | undefined;
    let starting: Promise<void> | undefined;
    let startup: AbortController | undefined;

    async function stopGateway() {
        startup?.abort();
        gateway?.controller.abort();
        await gateway?.done;
    }

    const channelEnabled = (localOnly = false) =>
        hasOpenClawChannel({ probe: nodeFsProbe }, { dir: stateDir, configPath }, { localOnly });
    const channelReady = async () => await gatewayRunning() && await localChannelReady(stateDir);

    // A port can open before the plugin loads. A stale peer file can survive a crash.
    async function waitForChannel(signal: AbortSignal, timeoutMs: number) {
        const deadline = Date.now() + timeoutMs;
        do {
            signal.throwIfAborted();
            if (await channelReady()) return;
            await sleep(openclaw.pollMs ?? 500, signal);
        } while (Date.now() < deadline);
        throw new InstallError('OR3 couldn’t reach OpenClaw. Try again to resume setup.');
    }

    // Own only the local process we started. No launch agent, login item or takeover.
    async function startGateway(signal: AbortSignal) {
        // A running gateway may still be loading the channel. Never replace a listener.
        if (await gatewayRunning()) {
            await waitForChannel(signal, openclaw.handOverTimeoutMs ?? 12_000);
            return;
        }
        signal.throwIfAborted();
        if (!gateway) {
            const controller = new AbortController();
            const done = cli(['gateway', 'run', '--bind', 'loopback'], controller.signal, 0)
                .then(() => {}, () => {})
                .finally(() => { if (gateway?.controller === controller) gateway = undefined; });
            gateway = { controller, done };
        }
        const { controller, done } = gateway;
        // Wake the wait on early exit without leaving a timer running.
        void done.then(() => controller.abort());
        try {
            await waitForChannel(AbortSignal.any([controller.signal, signal]), openclaw.handOverTimeoutMs ?? 90_000);
        } catch {
            controller.abort();
            await done;
            throw new InstallError('OpenClaw couldn’t start. Close any other copy and try again.');
        }
    }

    async function ensureGateway(selection: string) {
        const [selected, agent, extra] = selection.split('/');
        if (selected !== profile || extra !== undefined || (agent !== undefined && !PROFILE_ID_PATTERN.test(agent))) return;
        if (starting) return starting;
        if (!findOwnProgram(context, 'openclaw') || !channelEnabled(true)) return;
        startup = new AbortController();
        const { signal } = startup;
        // A live plugin can use a different gateway port from the one in the config.
        starting = localChannelReady(stateDir).then(ready => {
            if (!ready) return startGateway(signal);
        }).finally(() => {
            startup = undefined;
            starting = undefined;
        });
        return starting;
    }

    function bundledPackage(): string {
        const dir = options.openclawPackageDir;
        try {
            const read = <T>(name: string) => JSON.parse(fs.readFileSync(path.join(dir!, name), 'utf8')) as T;
            const manifest = read<{ id?: string; channels?: string[] }>('openclaw.plugin.json');
            const packaged = read<{ name?: string; version?: string }>('package.json');
            if (
                packaged.name === OPENCLAW_PLUGIN_PACKAGE &&
                packaged.version === OR3_OPENCLAW_VERSION &&
                manifest.id === PLUGIN_ID &&
                manifest.channels?.includes('or3')
            ) {
                return path.resolve(dir!);
            }
        } catch {
            // Reported below.
        }
        throw new InstallError('The OR3 plugin in this app is missing or damaged. Reinstall OR3 and try again.');
    }

    async function inspect(): Promise<InstallPlan | undefined> {
        const program = findOwnProgram(context, 'openclaw');
        const missing = !program;
        if (runtime && (missing || !fs.existsSync(configPath) || fs.existsSync(pendingSetup))) {
            return {
                agentKey: 'openclaw',
                kind: missing ? 'install' : 'hand_over',
                what: missing ? 'OpenClaw and OR3’s plugin' : 'OR3’s plugin for OpenClaw',
                from: missing ? 'OpenClaw and OR3' : 'OR3',
                note: 'OpenClaw runs locally and can use files and commands on this Mac. Your browser gets admin access to OpenClaw for setup.' +
                    (fs.existsSync(configPath) && !channelEnabled() ? ' OR3 backs up your OpenClaw settings first. ' + RESTART_IF_RUNNING_NOTE : ''),
            };
        }
        if (missing || (options.installOpenClawApp && !fs.existsSync(configPath))) {
            if (options.installOpenClawApp) {
                const installed = openClawApp(homeDir);
                return {
                    agentKey: 'openclaw',
                    kind: installed ? 'hand_over' : 'install',
                    what: installed ? 'OR3’s plugin for OpenClaw' : 'OpenClaw and OR3’s plugin',
                    from: installed ? 'OR3' : 'OpenClaw Foundation and OR3',
                    ...(!installed && { downloadBytes: OPENCLAW_DMG.bytes }),
                    note: `${installed ? '' : 'OR3 installs OpenClaw in your Applications folder. '}Finish setup in OpenClaw. ${RESTART_IF_RUNNING_NOTE}`,
                };
            }
            return {
                agentKey: 'openclaw',
                kind: 'hand_over',
                what: 'OpenClaw, and OR3’s plugin for it',
                from: 'OpenClaw',
                note: `Follow OpenClaw’s installation guide. OR3 adds its plugin after setup. ${RESTART_IF_RUNNING_NOTE}`,
            };
        }
        const outdated = pluginUpdateAvailable();
        const enabled = channelEnabled();
        if (enabled && !outdated) return undefined;
        const restart = await gatewayRunning();
        return {
            agentKey: 'openclaw',
            kind: outdated ? 'update' : 'add_plugin',
            what: `OR3’s plugin ${OR3_OPENCLAW_VERSION} for your OpenClaw`,
            from: 'OR3, included with this app',
            note: `OR3 backs up OpenClaw’s settings first.${restart ? ` ${RESTART_NOTE}` : ''}` +
                (runtime && program === managedProgram ? ' Your browser gets admin access to OpenClaw if setup is needed.' : ''),
        };
    }

    let recovery = Promise.resolve();

    /** Take out what an unfinished install added. Settings someone else changed since are left alone. */
    async function undo(pending: NonNullable<OpenClawState['pending']>) {
        const untouched = !pending.edited && fileHash(pending.configPath) === pending.lastHash;
        if (!pending.hadPlugin && findOwnProgram(context, 'openclaw')) {
            await cli(['plugins', 'uninstall', PLUGIN_ID, '--force']).catch(() => undefined);
        }
        // A plugin that was there before comes back as it was.
        if (pending.pluginBackup && fs.existsSync(pending.pluginBackup)) {
            removeTree(pluginDir);
            fs.cpSync(pending.pluginBackup, pluginDir, { recursive: true, verbatimSymlinks: true });
            removeTree(pending.pluginBackup);
        }
        if (untouched && fs.existsSync(pending.backup)) restoreFile(pending.configPath, pending.backup);
        const { pending: _done, ...rest } = state();
        save(rest);
    }

    async function waitForOpenClaw(report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        const firstRun = !fs.existsSync(configPath);
        if (options.installOpenClawApp) {
            const app = await installMacApp(context, report, signal);
            await options.onChanged?.();
            signal.throwIfAborted();
            if (!fs.existsSync(configPath) || !(await gatewayRunning())) {
                const args = env.OPENCLAW_HOME ? ['--env', 'OPENCLAW_HOME=' + env.OPENCLAW_HOME, app] : [app];
                const opened = await runProgram('/usr/bin/open', args, {
                    cwd: homeDir, env: childEnv(context), signal, timeoutMs: 30_000,
                });
                if (opened.code !== 0) throw new InstallError('Open OpenClaw from Applications to finish setup.');
            }
        } else {
            if (!options.openLink) throw new InstallError('Install OpenClaw from its website, then try again.');
            await options.openLink(OPENCLAW_DOWNLOAD_PAGE);
        }
        report({ phase: 'installing', sentence: 'Finish setup in OpenClaw.' });
        const deadline = Date.now() + (openclaw.handOverTimeoutMs ?? 60 * 60 * 1000);
        for (;;) {
            // New programs may be in folders that did not exist before.
            await options.onChanged?.();
            // The app writes settings before onboarding finishes. Let its gateway
            // start before changing them or trying to restart it.
            if (findOwnProgram(context, 'openclaw') && fs.existsSync(configPath) &&
                (!firstRun || !options.installOpenClawApp || await gatewayRunning())) return;
            if (Date.now() > deadline) {
                throw new InstallError('OR3 is still waiting for OpenClaw. Finish its setup, then try again.');
            }
            await sleep(openclaw.pollMs ?? 3000, signal);
        }
    }

    async function addPlugin(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        const source = bundledPackage();
        const versionText = (await required(['--version'], signal)).stdout;
        const version = /\b(\d{4}\.\d+\.\d+(?:-[\w.]+)?)/.exec(versionText)?.[1];
        const range = REVIEWED_VERSIONS.openclaw;
        if (version && (compareVersions(version, range.minimum) < 0 || compareVersions(version, range.unsupportedFrom!) >= 0)) {
            throw new InstallError('Your OpenClaw version doesn’t work with OR3 yet. Update OpenClaw, then try again.');
        }
        if (!fs.existsSync(configPath)) {
            throw new InstallError('Finish setting up OpenClaw, then try again.');
        }
        const before = state();
        const hadPlugin = fs.existsSync(pluginDir);
        const backup = path.join(root, 'backups', `openclaw-${new Date().toISOString().replaceAll(':', '-')}.json`);
        writeFileAtomic(backup, fs.readFileSync(configPath));
        const pluginBackup = hadPlugin ? backup.replace(/\.json$/, '-plugin') : undefined;
        if (pluginBackup) fs.cpSync(pluginDir, pluginBackup, { recursive: true, verbatimSymlinks: true });
        const lastHash = fileHash(backup);
        const pending: NonNullable<OpenClawState['pending']> = { backup, configPath, hadPlugin, lastHash, pluginBackup };
        save({ ...before, pending });

        const look = () => {
            if (fileHash(configPath) !== pending.lastHash) pending.edited = true;
        };
        /** Only a command that changes the settings may say how OR3 left them. */
        const step = async (args: string[], reads = false) => {
            signal.throwIfAborted();
            look();
            try {
                return await required(args, signal);
            } finally {
                if (reads) look();
                else pending.lastHash = fileHash(configPath);
                save({ ...before, pending });
            }
        };
        try {
            report({ phase: 'installing', sentence: 'Adding OR3 to OpenClaw.', progress: 0.2 });
            const help = (await cli(['plugins', 'install', '--help'], signal)).stdout;
            await step([
                'plugins', 'install', source, '--force',
                ...(help.includes('--accept-capabilities') ? ['--accept-capabilities'] : []),
            ]);
            if (plan.kind === 'update' && installedPluginVersion() !== OR3_OPENCLAW_VERSION) {
                throw new InstallError('OpenClaw didn’t install the new OR3 plugin. Try again.');
            }
            await step(['plugins', 'enable', PLUGIN_ID]);
            // An allow list that leaves OR3 out would keep it off. Add to it, never replace it.
            const allowed = await cli(['config', 'get', 'plugins.allow', '--json'], signal);
            let list: unknown;
            try {
                list = allowed.code === 0 ? JSON.parse(allowed.stdout) : undefined;
            } catch {
                list = undefined;
            }
            if (Array.isArray(list) && list.length && !list.includes(PLUGIN_ID)) {
                await step(['config', 'set', 'plugins.allow', JSON.stringify([...(list as unknown[]), PLUGIN_ID])]);
            }
            report({ phase: 'installing', sentence: 'Turning on OR3 in OpenClaw.', progress: 0.6 });
            await step(['config', 'set', 'channels.or3.enabled', 'true']);

            report({ phase: 'installing', sentence: 'Checking that OpenClaw loads it.', progress: 0.8 });
            const inspected = await step(['plugins', 'inspect', PLUGIN_ID, '--json'], true);
            const { plugin } = JSON.parse(inspected.stdout.slice(inspected.stdout.indexOf('{'))) as { plugin?: { status?: string } };
            if (plugin?.status !== 'loaded') throw new InstallError('OpenClaw couldn’t load the OR3 plugin. Try again.');
            signal.throwIfAborted();
        } catch (error) {
            report({ phase: 'installing', sentence: 'Putting OpenClaw back as it was.', canCancel: false });
            await undo(pending);
            signal.throwIfAborted();
            throw installFailure(error);
        }
        if (pluginBackup) removeTree(pluginBackup);
        const added = before.added || !hadPlugin;
        // The first backup is the one from before OR3, and the one removal should restore. It is out of
        // date once the settings have changed since OR3 last left them: removal then only takes the plugin out.
        look();
        const original = pending.edited ? undefined : !before.added ? backup : before.installedHash === lastHash ? before.backup : undefined;
        save({ added, backup: original, configPath, installedHash: fileHash(configPath) });

        const restart =
            plan.note?.includes(RESTART_NOTE) ||
            (plan.note?.includes(RESTART_IF_RUNNING_NOTE) && (await gatewayRunning()));
        if (restart) {
            report({ phase: 'installing', sentence: 'Restarting OpenClaw’s gateway.', progress: 0.9, canCancel: false });
            if (gateway) {
                await stopGateway();
                await ensureGateway(profile);
            } else {
                const result = await cli(['gateway', 'restart']).catch(() => undefined);
                if (result?.code !== 0 && !await channelReady()) {
                    throw new InstallError('OR3 is added. Restart OpenClaw to connect.');
                }
                await waitForChannel(signal, openclaw.handOverTimeoutMs ?? 30_000);
            }
        }
    }

    // Browser sign-in can select a default without writing agents.defaults.model.
    // The signed-out catalog also includes available, unconfigured local models.
    async function modelReady(signal: AbortSignal): Promise<boolean | undefined> {
        try {
            const result = await cli(['models', 'list', '--json'], signal, 30_000);
            if (result.code !== 0) return undefined;
            const { models } = JSON.parse(result.stdout) as {
                models?: Array<{ available?: boolean; tags?: string[] }>;
            };
            if (!Array.isArray(models)) return undefined;
            return models.some((model) => model.available === true &&
                (model.tags?.includes('default') || model.tags?.includes('configured')));
        } catch {
            signal.throwIfAborted();
            return undefined; // The gateway can reload while the provider is being saved.
        }
    }

    async function setupRuntime(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        // A previous OpenClaw install may leave settings but no provider or running channel.
        // Mark it before publishing the executable so an interrupted install remains resumable.
        writeFileAtomic(pendingSetup, '');
        if (!findOwnProgram(context, 'openclaw')) await installRuntime(context, report, signal);
        if (!fs.existsSync(configPath)) {
            if (await gatewayRunning()) throw new InstallError('Another app is using OpenClaw’s port. Close it and try again.');
            report({ phase: 'installing', sentence: 'Setting up OpenClaw.' });
            const setup = await cli(['setup', '--baseline', '--json'], signal);
            if (setup.code !== 0 || !fs.existsSync(configPath)) {
                throw new InstallError('OpenClaw couldn’t create its settings. Check your folder permissions and try again.');
            }
        }
        if (!channelEnabled() || pluginUpdateAvailable()) await addPlugin(plan, report, signal);
        if (!channelEnabled()) throw new InstallError('OpenClaw’s OR3 channel is disabled. Enable it in OpenClaw and try again.');
        report({ phase: 'installing', sentence: 'Starting OpenClaw.' });
        const stop = () => { void stopGateway(); };
        signal.throwIfAborted();
        signal.addEventListener('abort', stop, { once: true });
        try {
            await ensureGateway(profile);
            const deadline = Date.now() + (openclaw.handOverTimeoutMs ?? 60 * 60_000);
            let opened = false;
            let failures = 0;
            let restarted = false;
            let offlineSince = 0;
            for (;;) {
                signal.throwIfAborted();
                if (Date.now() > deadline) {
                    throw new InstallError(offlineSince || !opened
                        ? 'OR3 couldn’t reach OpenClaw. Try again to resume setup.'
                        : 'Finish OpenClaw setup in your browser, then try again.');
                }
                // Provider sign-in may reload the gateway or change only its account store.
                // Keep a single model check in flight, without reading account files.
                if (!await channelReady()) {
                    if (!offlineSince) offlineSince = Date.now();
                    if (Date.now() - offlineSince >= 30_000) {
                        throw new InstallError('OR3 couldn’t reach OpenClaw. Try again to resume setup.');
                    }
                    if (!gateway && !restarted && !await gatewayRunning()) {
                        restarted = true;
                        await ensureGateway(profile);
                    } else {
                        await sleep(openclaw.pollMs ?? 500, signal);
                    }
                    continue;
                }
                offlineSince = 0;
                const ready = await modelReady(signal);
                signal.throwIfAborted();
                if (!await channelReady()) continue;
                if (!channelEnabled()) throw new InstallError('OpenClaw’s OR3 channel is disabled. Enable it in OpenClaw and try again.');
                if (ready) break;
                if (ready === undefined) {
                    if (++failures >= 3) throw new InstallError('OR3 couldn’t check OpenClaw’s models. Try again to resume setup.');
                } else {
                    failures = 0;
                }
                if (ready === false && !opened) {
                    await showDashboard(signal, setupUrl);
                    report({ phase: 'installing', sentence: 'Connect a model provider in your browser.' });
                    opened = true;
                }
                await sleep(openclaw.pollMs ?? 3000, signal);
            }
            signal.throwIfAborted();
            fs.rmSync(pendingSetup, { force: true });
        } catch (error) {
            await stopGateway();
            throw error;
        } finally {
            signal.removeEventListener('abort', stop);
        }
    }

    async function install(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        try {
            signal.throwIfAborted();
            report({ phase: 'checking', sentence: 'Checking this computer.' });
            const found = await inspect();
            if (!found || found.kind !== plan.kind || found.what !== plan.what || ((runtime || plan.kind === 'update') && found.note !== plan.note)) {
                throw new InstallError(SENTENCES.changed);
            }
            // Fail before opening a browser when there is nothing to add afterwards.
            bundledPackage();
            const setup = plan.kind === 'install' || plan.kind === 'hand_over';
            if (runtime && plan.kind !== 'update' && (setup || findOwnProgram(context, 'openclaw') === managedProgram)) await setupRuntime(plan, report, signal);
            else {
                if (setup) await waitForOpenClaw(report, signal);
                await addPlugin(plan, report, signal);
            }
            signal.throwIfAborted();
            report({ phase: 'ready', sentence: 'OpenClaw is ready.', progress: 1 });
        } catch (error) {
            signal.throwIfAborted();
            throw installFailure(error);
        }
        await options.onChanged?.();
    }

    return {
        agentKey: 'openclaw',
        plan: () => inspect(),
        install: exclusive(async (...args: Parameters<typeof install>) => {
            await recovery;
            await install(...args);
        }),
        async recover() {
            const { pending } = state();
            if (!pending) return;
            const undone = undo(pending);
            recovery = undone.catch(() => {});
            await undone;
        },
        pluginUpdateAvailable,
        ensureGateway,
        async openDashboard(signal, requireCurrent) {
            if (!await channelReady()) throw new Error('agent_offline');
            requireCurrent();
            await showDashboard(signal, dashboardUrl, requireCurrent);
        },
        async close() {
            await stopGateway();
            await starting?.catch(() => {});
        },
        async remove() {
            await stopGateway();
            const { pending, added, backup, installedHash } = state();
            if (pending) await undo(pending);
            if (added && findOwnProgram(context, 'openclaw')) {
                const untouched = fileHash(configPath) === installedHash;
                const result = await cli(['plugins', 'uninstall', PLUGIN_ID, '--force']);
                if (result.code !== 0) {
                    throw new InstallError('OR3 couldn’t remove its plugin from OpenClaw. Try again.');
                }
                if (untouched && backup && fs.existsSync(backup)) restoreFile(configPath, backup);
            }
            removeTree(root);
            await options.onChanged?.();
        },
    };
}
