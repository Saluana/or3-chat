/**
 * Codex in OR3's own folder: the exact locked npm packages, installed with the connector's own Node.
 * Everything happens in a new staging folder. It becomes current only after it has started once.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { InstallError } from '../../../agent-link/src/contract/index.ts';
import type { AgentInstaller, InstallPlan, InstallReport } from '../../../agent-link/src/contract/index.ts';
import { codexAdapterUsable, compareVersions } from '../catalog/detector.ts';
import {
    CODEX_ADAPTER_ENTRY,
    managedBinDir,
    managedCodex,
    managedCodexDir,
    managedStateFile,
    readManagedState,
} from '../catalog/managed.ts';
import type { ManagedCodexCopy, ManagedCodexState } from '../catalog/managed.ts';
import { acpHello } from './acp-check.ts';
import { CODEX_LOCKFILE, CODEX_PACKAGE_JSON, CODEX_SIZES } from './codex-lock.ts';
import { directorySize, removeTree, writeFileAtomic, writeState } from './files.ts';
import { runProgram } from './process.ts';
import {
    childEnv,
    exclusive,
    findOwnProgram,
    installContext,
    installFailure,
    requireFreeSpace,
    SENTENCES,
    type Context,
    type InstallerOptions,
} from './shared.ts';

interface LockedPackage {
    version?: string;
    optional?: boolean;
    os?: readonly string[];
    cpu?: readonly string[];
    dependencies?: Readonly<Record<string, string>>;
}

export interface CodexSource {
    packageJson: object;
    lockfile: { packages: Readonly<Record<string, LockedPackage>> };
    sizes: Record<'full' | 'adapter', { downloadBytes: number; diskBytes: number }>;
    registry: string;
}

/** The reviewed source. Tests pass a local registry instead. */
export const CODEX_SOURCE: CodexSource = {
    packageJson: CODEX_PACKAGE_JSON,
    lockfile: CODEX_LOCKFILE,
    sizes: CODEX_SIZES,
    registry: 'https://registry.npmjs.org/',
};

export interface CodexInstaller extends AgentInstaller {
    remove(): Promise<void>;
    /** Tidy up after a crash and point the start script at today's Node. Call once at startup. */
    recover(): Promise<void>;
    /** The current copy has worked, so the one before it can go. */
    confirmWorking(): Promise<void>;
    /** Go back to the copy before this one. False when there is none. */
    rollback(): Promise<boolean>;
}

const NPM_TIMEOUT_MS = 30 * 60 * 1000;
const SPARE_BYTES = 200 * 1024 * 1024;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** npm ships next to Node: `<prefix>/bin/node` and `<prefix>/lib/node_modules/npm`. */
function findNpm(nodePath: string): string | undefined {
    const nodes = [nodePath];
    try {
        nodes.push(fs.realpathSync(nodePath));
    } catch {
        // A missing Node fails below.
    }
    return nodes
        .flatMap((node) => [
            path.join(path.dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
            path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ])
        .find((candidate) => fs.existsSync(candidate));
}

export function createCodexInstaller(options: InstallerOptions = {}, source: CodexSource = CODEX_SOURCE): CodexInstaller {
    const context = installContext(options);
    const root = path.join(context.agentsDir, 'codex');
    const cache = path.join(context.agentsDir, '.cache', 'npm');
    const launcher = path.join(managedBinDir(context.homeDir), 'codex-acp');
    const adapterLock = source.lockfile.packages['node_modules/@agentclientprotocol/codex-acp']!;
    const version = adapterLock.version!;
    /** The oldest Codex the adapter accepts, from its own package.json. */
    const minimumCodex = (adapterLock.dependencies?.['@openai/codex'] ?? '').replace(/^\D+/, '');

    const state = () => readManagedState<ManagedCodexState>(context.homeDir, 'codex') ?? {};
    const save = (next: ManagedCodexState) => writeState(managedStateFile(context.homeDir, 'codex'), next);
    const healthy = (copy: ManagedCodexCopy) => {
        const dir = managedCodexDir(context.homeDir, copy);
        return fs.existsSync(path.join(dir, CODEX_ADAPTER_ENTRY)) && (!copy.codexPath || fs.existsSync(copy.codexPath));
    };

    async function codexVersion(executable: string, signal: AbortSignal): Promise<string | undefined> {
        try {
            const result = await runProgram(executable, ['--version'], {
                cwd: context.homeDir,
                env: childEnv(context, codexHomeEnv()),
                signal,
                timeoutMs: 15_000,
            });
            return result.code === 0 ? /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(result.stdout)?.[1] : undefined;
        } catch {
            signal.throwIfAborted();
            return undefined;
        }
    }
    const codexHomeDir = () =>
        context.env.CODEX_HOME && path.isAbsolute(context.env.CODEX_HOME)
            ? context.env.CODEX_HOME
            : path.join(context.homeDir, '.codex');
    const codexHomeEnv = (): Record<string, string> =>
        context.env.CODEX_HOME ? { CODEX_HOME: context.env.CODEX_HOME } : {};

    /** A Codex the person already has that the adapter can use. */
    async function ownCodex(signal: AbortSignal): Promise<{ path: string; version: string } | undefined> {
        const executable = findOwnProgram(context, 'codex');
        if (!executable) return undefined;
        const found = await codexVersion(executable, signal);
        return found && compareVersions(found, minimumCodex) >= 0 ? { path: executable, version: found } : undefined;
    }

    async function inspect(signal: AbortSignal): Promise<{ plan: InstallPlan; codexPath?: string } | undefined> {
        const theirs = findOwnProgram(context, 'codex-acp');
        if (theirs && codexAdapterUsable(theirs)) return undefined;
        const current = managedCodex(context.homeDir);
        if (current?.version === version) {
            if (!current.codexPath) return undefined;
            const found = await codexVersion(current.codexPath, signal);
            if (found && compareVersions(found, minimumCodex) >= 0) return undefined;
        }
        const codex = await ownCodex(signal);
        const sizes = source.sizes[codex ? 'adapter' : 'full'];
        const kind = state().current ? 'update' : codex ? 'add_adapter' : 'install';
        return {
            codexPath: codex?.path,
            plan: {
                agentKey: 'codex',
                kind,
                what: codex ? `OR3’s adapter for your Codex ${codex.version}` : 'Codex and the OR3 adapter for it',
                from: codex
                    ? 'The Agent Client Protocol project, from npm'
                    : 'OpenAI and the Agent Client Protocol project, from npm',
                ...sizes,
                note: `It goes into OR3's own folder in your Library. ${
                    theirs
                        ? 'The adapter you already have stays as it is.'
                        : codex
                          ? 'Your Codex and its sign-in stay as they are.'
                          : 'Your Codex sign-in is used if you have one.'
                }`,
            },
        };
    }

    function writeLauncher(copy: ManagedCodexCopy) {
        const entry = path.join(managedCodexDir(context.homeDir, copy), CODEX_ADAPTER_ENTRY);
        const lines = [
            '#!/bin/sh',
            '# Written by OR3. Starts its own copy of the Codex adapter.',
            copy.codexPath ? `export CODEX_PATH=${shellQuote(copy.codexPath)}` : 'unset CODEX_PATH',
            // A Codex installed as a script needs `node`, which a Mac app's path does not have.
            `PATH="\${PATH:+$PATH:}"${shellQuote(path.dirname(context.nodePath))}`,
            'export PATH',
            `exec ${shellQuote(context.nodePath)} ${shellQuote(entry)} "$@"`,
            '',
        ];
        writeFileAtomic(launcher, lines.join('\n'), 0o700);
        fs.chmodSync(launcher, 0o700);
    }

    /** Remove copies that are neither current nor the one kept back, and anything half made. */
    function sweep() {
        const { current, previous } = state();
        let entries: string[] = [];
        try {
            entries = fs.readdirSync(root);
        } catch {
            return;
        }
        const keep = new Set(['state.json', current?.dir, previous?.dir]);
        for (const entry of entries) if (!keep.has(entry)) removeTree(path.join(root, entry));
    }

    async function npmInstall(staging: string, adapterOnly: boolean, report: (r: InstallReport) => void, signal: AbortSignal) {
        const npm = options.npmCliPath ?? findNpm(context.nodePath);
        if (!npm || !fs.existsSync(npm)) {
            throw new InstallError("OR3 couldn't find the tool it installs with. Reinstall OR3 and try again.");
        }
        const home = path.join(staging, '.home');
        fs.mkdirSync(home, { mode: 0o700 });
        writeFileAtomic(path.join(staging, 'package.json'), JSON.stringify(source.packageJson));
        writeFileAtomic(path.join(staging, 'package-lock.json'), JSON.stringify(source.lockfile));
        // Empty settings files, so the person's own .npmrc is never read.
        const userConfig = path.join(home, 'user.npmrc');
        const globalConfig = path.join(home, 'global.npmrc');
        fs.writeFileSync(userConfig, '');
        fs.writeFileSync(globalConfig, '');

        const { downloadBytes } = source.sizes[adapterOnly ? 'adapter' : 'full'];
        const downloading = 'Downloading Codex.';
        report({ phase: 'downloading', sentence: downloading, progress: 0 });
        let finished = false;
        let busy = false;
        const meter = setInterval(() => {
            if (busy) return;
            busy = true;
            void directorySize(cache).then((size) => {
                busy = false;
                if (finished) return;
                const fraction = Math.min(1, size / downloadBytes);
                report(
                    fraction < 0.98
                        ? { phase: 'downloading', sentence: downloading, progress: fraction * 0.8 }
                        : { phase: 'installing', sentence: 'Installing Codex.', progress: 0.8 },
                );
            });
        }, 500);
        try {
            const result = await runProgram(
                context.nodePath,
                [
                    npm,
                    'ci',
                    '--ignore-scripts',
                    '--no-audit',
                    '--no-fund',
                    '--omit=dev',
                    ...(adapterOnly ? ['--omit=optional'] : []),
                    `--userconfig=${userConfig}`,
                    `--globalconfig=${globalConfig}`,
                    `--cache=${cache}`,
                    `--registry=${source.registry}`,
                    '--no-update-notifier',
                    '--fetch-retries=2',
                    // npm's own pauses add up to over a minute before a person hears there is no internet.
                    '--fetch-retry-mintimeout=2000',
                    '--fetch-retry-maxtimeout=10000',
                    '--loglevel=error',
                ],
                { cwd: staging, env: childEnv(context, { HOME: home }), signal, timeoutMs: NPM_TIMEOUT_MS },
            );
            if (result.code !== 0) throw installFailure(new Error(result.stderr));
        } finally {
            finished = true;
            clearInterval(meter);
        }
    }

    /** Every locked package for this computer is there, at the locked version. */
    function verifyTree(staging: string, adapterOnly: boolean) {
        for (const [name, locked] of Object.entries(source.lockfile.packages)) {
            if (!name) continue;
            if (locked.optional && (adapterOnly || !locked.os?.includes(process.platform))) continue;
            if (locked.optional && !locked.cpu?.includes(process.arch)) continue;
            let found: unknown;
            try {
                found = JSON.parse(fs.readFileSync(path.join(staging, name, 'package.json'), 'utf8')).version;
            } catch {
                found = undefined;
            }
            if (found !== locked.version) throw new InstallError(SENTENCES.checksum);
        }
    }

    async function testStart(staging: string, codexPath: string | undefined, signal: AbortSignal) {
        const home = path.join(staging, '.home');
        const codexHome = path.join(home, '.codex');
        fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        // A throwaway home: the test reads no sign-in and writes nothing of the person's.
        const env = childEnv(context, { HOME: home, CODEX_HOME: codexHome, ...(codexPath ? { CODEX_PATH: codexPath } : {}) });
        const codex = codexPath ?? path.join(staging, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
        try {
            const result = await runProgram(codexPath ? codex : context.nodePath, codexPath ? ['--version'] : [codex, '--version'], {
                cwd: home,
                env,
                signal,
                timeoutMs: 30_000,
            });
            if (result.code !== 0) throw new Error(result.stderr);
            await acpHello({
                command: context.nodePath,
                args: [path.join(staging, CODEX_ADAPTER_ENTRY)],
                cwd: home,
                env,
                signal,
            });
        } catch (error) {
            signal.throwIfAborted();
            throw installFailure(error, "Codex was downloaded but didn't start. Try again.");
        }
    }

    function signedIn(): boolean {
        const codexHome = codexHomeDir();
        if (fs.existsSync(path.join(codexHome, 'auth.json'))) return true;
        try {
            return /^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/m.test(
                fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'),
            );
        } catch {
            return false;
        }
    }

    async function install(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        let staging: string | undefined;
        try {
            signal.throwIfAborted();
            report({ phase: 'checking', sentence: 'Checking this computer.' });
            const found = await inspect(signal);
            if (!found || found.plan.kind !== plan.kind || found.plan.what !== plan.what) {
                throw new InstallError(SENTENCES.changed);
            }
            const adapterOnly = !!found.codexPath;
            const { downloadBytes, diskBytes } = source.sizes[adapterOnly ? 'adapter' : 'full'];
            requireFreeSpace(context, downloadBytes + diskBytes + SPARE_BYTES);
            fs.mkdirSync(root, { recursive: true, mode: 0o700 });
            staging = path.join(root, `.staging-${randomBytes(6).toString('hex')}`);
            fs.mkdirSync(staging, { mode: 0o700 });

            await npmInstall(staging, adapterOnly, report, signal);
            signal.throwIfAborted();
            report({ phase: 'installing', sentence: 'Checking that Codex starts.', progress: 0.9 });
            verifyTree(staging, adapterOnly);
            await testStart(staging, found.codexPath, signal);
            signal.throwIfAborted();

            // From here it must finish: a few renames and small writes.
            report({ phase: 'installing', sentence: 'Finishing up.', progress: 0.95, canCancel: false });
            removeTree(path.join(staging, '.home'));
            let dir = version;
            for (let copy = 2; fs.existsSync(path.join(root, dir)); copy++) dir = `${version}-${copy}`;
            fs.renameSync(staging, path.join(root, dir));
            staging = undefined;
            const next: ManagedCodexCopy = { dir, version, ...(found.codexPath ? { codexPath: found.codexPath } : {}) };
            const { current, previous, createdCodexHome: createdBefore } = state();
            const kept = current && healthy(current) ? current : previous && healthy(previous) ? previous : undefined;
            // Codex refuses a `CODEX_HOME` that doesn't exist, and a new person has none yet.
            const createdCodexHome = fs.mkdirSync(codexHomeDir(), { recursive: true, mode: 0o700 }) !== undefined;
            // The start script first: it must never name a folder that the state is about to drop.
            writeLauncher(next);
            save({
                current: next,
                ...(kept ? { previous: kept } : {}),
                ...(createdCodexHome || createdBefore ? { createdCodexHome: true } : {}),
            });
            sweep();
            removeTree(path.join(context.agentsDir, '.cache'));
        } catch (error) {
            if (staging) removeTree(staging);
            const failure = installFailure(error);
            // Only a lost connection keeps what was already downloaded, for the next try.
            if (signal.aborted || failure.message !== SENTENCES.network) {
                removeTree(path.join(context.agentsDir, '.cache'));
            }
            signal.throwIfAborted();
            throw failure;
        }
        await options.onChanged?.();
        report(
            signedIn()
                ? { phase: 'ready', sentence: 'Codex is ready.', progress: 1 }
                : { phase: 'needs_sign_in', sentence: 'Codex is installed. Sign in to start.', progress: 1 },
        );
    }

    return {
        agentKey: 'codex',
        async plan(signal) {
            return (await inspect(signal))?.plan;
        },
        install: exclusive(install),
        async remove() {
            if (options.isAgentRunning?.('codex')) throw new InstallError('Disconnect Codex first, then try again.');
            try {
                const { createdCodexHome } = state();
                removeTree(launcher);
                removeTree(root);
                if (createdCodexHome && fs.existsSync(codexHomeDir()) && !fs.readdirSync(codexHomeDir()).length) {
                    fs.rmdirSync(codexHomeDir());
                }
                removeTree(path.join(context.agentsDir, '.cache'));
                for (const folder of [managedBinDir(context.homeDir), context.agentsDir, path.dirname(context.agentsDir)]) {
                    if (fs.existsSync(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
                }
            } catch (error) {
                throw installFailure(error, "OR3 couldn't remove its copy of Codex. Try again.");
            }
            await options.onChanged?.();
        },
        async recover() {
            if (!fs.existsSync(root)) return;
            const { current, previous } = state();
            if (current && !healthy(current) && previous && healthy(previous)) save({ ...state(), current: previous, previous: undefined });
            sweep();
            const now = state().current;
            if (now && healthy(now)) writeLauncher(now);
            else removeTree(launcher);
        },
        async confirmWorking() {
            const { current, previous } = state();
            if (!current || !previous) return;
            save({ ...state(), previous: undefined });
            sweep();
        },
        async rollback() {
            const { previous } = state();
            if (!previous || !healthy(previous)) return false;
            writeLauncher(previous);
            save({ ...state(), current: previous, previous: undefined });
            sweep();
            await options.onChanged?.();
            return true;
        },
    };
}
