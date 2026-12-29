/**
 * OR3's plugin in an OpenClaw the person already has, added with OpenClaw's own commands. The settings
 * file is backed up first. On supported Macs, install the official app and wait for setup.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { InstallError } from '../../../agent-link/src/contract/index.ts';
import type { AgentInstaller, InstallPlan } from '../../../agent-link/src/contract/index.ts';
import { compareVersions, hasOpenClawChannel } from '../catalog/detector.ts';
import { nodeFsProbe } from '../catalog/executables.ts';
import { managedStateFile, readManagedState } from '../catalog/managed.ts';
import { OPENCLAW_PLUGIN_PACKAGE, PROFILE_ID_PATTERN, REVIEWED_VERSIONS } from '../catalog/reviewed-catalog.ts';
import { removeTree, writeFileAtomic, writeState } from './files.ts';
import { installMacApp, openClawApp, OPENCLAW_DMG } from './openclaw-mac.ts';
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
export const OR3_OPENCLAW_VERSION = '0.1.0';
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
}

export interface OpenClawInstaller extends AgentInstaller {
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

    const state = () => readManagedState<OpenClawState>(homeDir, 'openclaw') ?? {};
    const save = (next: OpenClawState) => writeState(managedStateFile(homeDir, 'openclaw'), next);

    async function cli(args: string[], signal?: AbortSignal, timeoutMs = 180_000): Promise<RunResult> {
        const program = findOwnProgram(context, 'openclaw');
        if (!program) throw new InstallError(SENTENCES.changed);
        const extra: Record<string, string> = {};
        for (const name of ['OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_GATEWAY_PORT']) {
            if (env[name] !== undefined) extra[name] = env[name]!;
        }
        const child = childEnv(context, extra);
        // Its own Node usually sits beside it, and that is the one it was installed for.
        child.PATH = [path.dirname(program), child.PATH].join(path.delimiter);
        return runProgram(program, named ? ['--profile', profile, ...args] : args, {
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
    function installedPlugin() {
        try {
            const file = path.join(pluginDir, 'package.json');
            const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string; files?: string[] };
            // Both bundled builds use 0.1.0. Recognize the old package by its file
            // list, leaving linked checkouts and unknown same-version builds alone.
            const singleAgent = pkg.name === OPENCLAW_PLUGIN_PACKAGE && pkg.version === '0.1.0' &&
                Array.isArray(pkg.files) && pkg.files.includes('src/peer-server.js') &&
                !pkg.files.includes('src/agents.js') && fs.lstatSync(pluginDir).isDirectory();
            return { version: String(pkg.version), singleAgent };
        } catch {
            return undefined;
        }
    }

    async function gatewayRunning(): Promise<boolean> {
        let port = Number(env.OPENCLAW_GATEWAY_PORT);
        try {
            port ||= Number(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway?.port);
        } catch {
            // No settings, or settings with comments: the usual port.
        }
        return listening(Number.isInteger(port) && port > 0 && port < 65_536 ? port : DEFAULT_GATEWAY_PORT);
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
        const missing = !findOwnProgram(context, 'openclaw');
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
        const installed = installedPlugin();
        const outdated = installed && (installed.singleAgent || compareVersions(installed.version, OR3_OPENCLAW_VERSION) < 0);
        const enabled = hasOpenClawChannel({ probe: nodeFsProbe }, { dir: path.dirname(configPath) });
        if (enabled && !outdated) return undefined;
        const restart = await gatewayRunning();
        return {
            agentKey: 'openclaw',
            kind: outdated ? 'update' : 'add_plugin',
            what: `OR3’s plugin ${OR3_OPENCLAW_VERSION} for your OpenClaw`,
            from: 'OR3, included with this app',
            note: `OR3 backs up OpenClaw’s settings first.${restart ? ` ${RESTART_NOTE}` : ''}`,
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
        const hadPlugin = installedPlugin() !== undefined;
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
            const result = await cli(['gateway', 'restart']).catch(() => undefined);
            if (result?.code !== 0) {
                report({ phase: 'ready', sentence: 'OR3 is added. Restart OpenClaw to connect.', progress: 1 });
                return;
            }
        }
        report({ phase: 'ready', sentence: 'OpenClaw is ready.', progress: 1 });
    }

    async function install(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        try {
            signal.throwIfAborted();
            report({ phase: 'checking', sentence: 'Checking this computer.' });
            const found = await inspect();
            if (!found || found.kind !== plan.kind || found.what !== plan.what) {
                throw new InstallError(SENTENCES.changed);
            }
            // Fail before opening a browser when there is nothing to add afterwards.
            bundledPackage();
            if (plan.kind === 'install' || plan.kind === 'hand_over') await waitForOpenClaw(report, signal);
            await addPlugin(plan, report, signal);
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
        async remove() {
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
