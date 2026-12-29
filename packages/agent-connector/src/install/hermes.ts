/**
 * Hermes through its own official installer, from one pinned release, checked against the checksum
 * here and run stage by stage. It installs where Hermes normally lives and updates itself afterwards.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { InstallError } from '../../../agent-link/src/contract/index.ts';
import type { AgentInstaller, InstallPlan, InstallReport } from '../../../agent-link/src/contract/index.ts';
import { managedStateFile, readManagedState } from '../catalog/managed.ts';
import type { ManagedHermesState } from '../catalog/managed.ts';
import { assertProfileId } from '../catalog/reviewed-catalog.ts';
import { isWithinDirectory } from '../catalog/working-directory.ts';
import { acpHello } from './acp-check.ts';
import { removeTree, writeFileAtomic, writeState } from './files.ts';
import { runProgram } from './process.ts';
import {
    childEnv,
    exclusive,
    findOwnProgram,
    installContext,
    installFailure,
    requireFreeSpace,
    SENTENCES,
    type InstallerOptions,
} from './shared.ts';

const COMMIT = '064c0c9df2d1df27a813b5978bcd11fd757dcb2d';

export interface HermesSource {
    version: string;
    commit: string;
    scriptUrl: string;
    scriptSha256: string;
    /** Hermes's own default ChatGPT model at this release. */
    signInModel: string;
    downloadBytes: number;
    diskBytes: number;
}

/** Release v1.1.0. To move on, read the new script in full, then update every value here. */
export const HERMES_SOURCE: HermesSource = {
    version: '1.1.0',
    commit: COMMIT,
    scriptUrl: `https://raw.githubusercontent.com/NousResearch/hermes-agent/${COMMIT}/scripts/install.sh`,
    scriptSha256: '4ce214a9ab9b862c1c950f2fa7fc5cb7d8da4e62fae82e3f775e82ce8ed0265c',
    signInModel: 'gpt-6-sol',
    // Measured by installing this release into an empty home on an Apple silicon Mac.
    downloadBytes: 1_000_000_000,
    diskBytes: 4_000_000_000,
};

export const HERMES_DESKTOP_PAGE = 'https://hermesagent.com/desktop#downloads';

/** `setup` and `gateway` ask questions or add a background service, so they are never run. */
const ALL_STAGES = ['prerequisites', 'repository', 'venv', 'python-deps', 'config', 'products', 'setup', 'gateway', 'complete'];
const STAGES: Array<{ name: string; phase: InstallReport['phase']; sentence: string }> = [
    { name: 'prerequisites', phase: 'checking', sentence: 'Checking what Hermes needs.' },
    { name: 'repository', phase: 'downloading', sentence: 'Downloading Hermes.' },
    { name: 'venv', phase: 'downloading', sentence: 'Setting up Python for Hermes.' },
    { name: 'python-deps', phase: 'downloading', sentence: 'Downloading what Hermes needs. This takes a while.' },
    { name: 'config', phase: 'installing', sentence: 'Preparing Hermes’s settings.' },
    { name: 'products', phase: 'installing', sentence: 'Building Hermes. This takes a few minutes.' },
    { name: 'complete', phase: 'installing', sentence: 'Finishing up.' },
];
// The pinned installer pipes Git's stderr. Ask for progress only for its two
// transfer commands, restoring the original PATH before Git runs any helpers.
const GIT_PROGRESS = `#!/bin/sh
export PATH="$OR3_GIT_PATH"
case "$1" in
    clone) shift; exec git clone --progress "$@" ;;
    -C) if [ "$3" = checkout ]; then
            printf '%s' "$2" > "$0.checkout"
            dir="$2"; shift 3; exec git -C "$dir" checkout --progress "$@"
        fi ;;
esac
exec git "$@"
`;

// A blobless clone downloads the actual files during checkout. Git can be
// silent for this entire transfer. Only measure the current checkout's pack.
function checkoutBytes(folder: string, home: string): number {
    try {
        const tree = fs.readFileSync(path.join(folder, 'git.checkout'), 'utf8');
        const relative = path.relative(home, tree);
        if (!/^\.hermes-clone-[a-zA-Z0-9]+\/tree$/.test(relative) && relative !== 'hermes-agent') return 0;
        const packs = path.join(tree, '.git', 'objects', 'pack');
        return fs.readdirSync(packs).filter(name => name.startsWith('tmp_pack_'))
            .reduce((sum, name) => sum + fs.lstatSync(path.join(packs, name)).size, 0);
    } catch {
        // Checkout has not started, or Git just finalized the pack.
        return 0;
    }
}

function repositoryProgress(line: string): InstallReport | undefined {
    const retry = /attempt ([23]) of ([23])/.exec(line);
    if (retry) return { phase: 'downloading', sentence: `Retrying Hermes download (attempt ${retry[1]} of ${retry[2]}).` };
    if (line.includes('Checking out ')) return { phase: 'downloading', sentence: 'Getting Hermes files.' };
    const match = /^(Receiving objects|Resolving deltas|Updating files|Checking out files):\s*\d+% \((\d+)\/(\d+)\)(?:, (\d+(?:\.\d+)? (?:KiB|MiB|GiB)))?/.exec(line);
    if (!match) return;
    const [, step, current, total, size] = match;
    const done = Number(current);
    const count = Number(total);
    if (!Number.isSafeInteger(count) || count <= 0 || done > count) return;
    const label = step === 'Receiving objects' ? 'Downloading Hermes' :
        step === 'Resolving deltas' ? 'Preparing Hermes' : 'Writing Hermes files';
    const progress = done / count;
    return {
        phase: 'downloading', progress,
        sentence: `${label} ${Math.floor(progress * 100)}%${size ? ` (${size})` : ''}`,
    };
}

const STAGE_TIMEOUT_MS = 45 * 60 * 1000;
const SCRIPT_LIMIT = 1024 * 1024;
const LAUNCHERS = ['hermes', 'hermes-agent', 'hermes-acp'];
/** Fixed by OpenAI's sign-in, so Hermes can't use another. */
const SIGN_IN_PORT = 1455;

export interface HermesOptions {
    source?: HermesSource;
    /** Replaced in tests. */
    download?: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
    pollMs?: number;
    handOverTimeoutMs?: number;
    /** Where ChatGPT's sign-in page sends the browser back to. Replaced in tests. */
    signInPort?: number;
}

export interface HermesInstaller extends AgentInstaller {
    remove(): Promise<void>;
    recover(): Promise<void>;
    /** Sign in with ChatGPT in the browser, with Hermes's own command. No terminal needed. */
    signIn(report: (report: InstallReport) => void, signal: AbortSignal, profileId?: string): Promise<void>;
}

function portFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
}

async function download(url: string, signal: AbortSignal): Promise<Uint8Array> {
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok || !response.body) throw new InstallError(SENTENCES.network);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > SCRIPT_LIMIT) throw new InstallError(SENTENCES.checksum);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

export function createHermesInstaller(options: InstallerOptions = {}, hermes: HermesOptions = {}): HermesInstaller {
    const context = installContext(options);
    const source = hermes.source ?? HERMES_SOURCE;
    const { env, homeDir } = context;
    const custom = env.HERMES_HOME && path.isAbsolute(env.HERMES_HOME) ? env.HERMES_HOME : undefined;
    const hermesHome = custom ?? path.join(homeDir, '.hermes');
    const installDir = path.join(hermesHome, 'hermes-agent');
    const binDir = path.join(homeDir, '.local', 'bin');
    const root = path.join(context.agentsDir, 'hermes');

    const state = () => readManagedState<ManagedHermesState>(homeDir, 'hermes') ?? {};
    const save = (next: ManagedHermesState) => writeState(managedStateFile(homeDir, 'hermes'), next);
    const signedIn = () => fs.existsSync(path.join(hermesHome, 'auth.json'));
    const hermesEnv = (extra: Record<string, string> = {}) =>
        childEnv(context, { ...(custom ? { HERMES_HOME: custom } : {}), ...extra });

    function inspect(): InstallPlan | undefined {
        const { incomplete } = state();
        if (!incomplete) {
            if (findOwnProgram(context, 'hermes')) return undefined;
            if (fs.existsSync(installDir)) {
                return {
                    agentKey: 'hermes',
                    kind: 'hand_over',
                    what: 'Hermes’s own app, to repair the Hermes on this computer',
                    from: 'Nous Research',
                    note: 'OR3 found a Hermes folder it didn’t create and won’t change it. Your browser opens the download.',
                };
            }
        }
        return {
            agentKey: 'hermes',
            kind: 'install',
            what: `Hermes ${source.version}`,
            from: 'Nous Research, with its official installer',
            downloadBytes: source.downloadBytes,
            diskBytes: source.diskBytes,
            note: 'Hermes installs in its usual place, adds the hermes command to your terminal and keeps itself up to date.',
        };
    }

    /** Take away a command OR3's unfinished install published, so Hermes doesn't look installed. */
    function withdrawLaunchers() {
        if (!state().createdLauncher) return;
        for (const name of LAUNCHERS) {
            const file = path.join(binDir, name);
            try {
                const stat = fs.lstatSync(file);
                const ours = stat.isSymbolicLink()
                    ? isWithinDirectory(path.resolve(binDir, fs.readlinkSync(file)), installDir)
                    : stat.isFile() && stat.size < 64 * 1024 && fs.readFileSync(file, 'utf8').includes(installDir);
                if (ours) fs.rmSync(file);
            } catch {
                // Not there.
            }
        }
    }

    async function runStages(script: string, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        const env = hermesEnv();
        const folder = path.dirname(script);
        writeFileAtomic(path.join(folder, 'git'), GIT_PROGRESS, 0o700);
        const repositoryEnv = {
            ...env, PATH: folder + path.delimiter + env.PATH, OR3_GIT_PATH: env.PATH!,
            LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '120',
        };
        const bash = async (args: string[], onLine?: (line: string) => void) =>
            runProgram('/bin/bash', [script, ...args], {
                cwd: folder,
                env: args[1] === 'repository' ? repositoryEnv : env,
                signal,
                timeoutMs: STAGE_TIMEOUT_MS,
                onLine,
            });

        // The script is the reviewed one, so this only fails when the pins above disagree.
        const manifest = await bash(['--manifest']);
        let names: unknown;
        try {
            names = JSON.parse(manifest.stdout).stages.map((stage: { name: unknown }) => stage.name);
        } catch {
            names = undefined;
        }
        if (JSON.stringify(names) !== JSON.stringify(ALL_STAGES)) throw new InstallError(SENTENCES.failed);

        for (const stage of STAGES) {
            signal.throwIfAborted();
            report({ phase: stage.phase, sentence: stage.sentence });
            let last = '';
            let received = 0;
            const monitor = stage.name === 'repository' ? setInterval(() => {
                const bytes = checkoutBytes(folder, hermesHome);
                if (!bytes || bytes === received || signal.aborted) return;
                received = bytes;
                const size = (bytes / 1_048_576).toFixed(1);
                report({ phase: 'downloading', sentence: `Downloading Hermes files (${size} MiB)` });
            }, 1000) : undefined;
            const result = await bash(
                ['--stage', stage.name, '--json', '--non-interactive', '--channel', 'stable', '--commit', source.commit],
                (line) => {
                    if (stage.name === 'repository') {
                        const update = repositoryProgress(line);
                        if (update && last !== update.sentence) {
                            last = update.sentence;
                            report(update);
                        }
                    }
                    if (line.includes('click Install in the macOS dialog')) {
                        report({
                            phase: 'checking',
                            sentence: 'macOS is asking to add Apple’s developer tools. Choose Install to continue.',
                        });
                    }
                },
            ).finally(() => clearInterval(monitor));
            const frame = result.stdout.trimEnd().split('\n').reverse().find((line) => line.startsWith('{"ok":'));
            let outcome: { ok?: boolean; reason?: string } = {};
            try {
                outcome = JSON.parse(frame ?? '{}') as typeof outcome;
            } catch {
                // Treated as a failure.
            }
            if (result.code !== 0 || outcome.ok !== true) {
                if (outcome.reason === 'git_missing') {
                    throw new InstallError('Git couldn’t start. Finish installing Apple’s Command Line Tools, then try again.');
                }
                if (outcome.reason === 'git_clone_failed') throw installFailure(new Error(result.stderr), 'Hermes couldn’t download from GitHub. Check your connection and try again.');
                throw installFailure(new Error(`${outcome.reason ?? ''}\n${result.stderr}`));
            }
        }
    }

    async function testStart(signal: AbortSignal) {
        const command = path.join(binDir, 'hermes');
        try {
            await acpHello({
                command,
                args: ['acp'],
                cwd: homeDir,
                env: hermesEnv(),
                signal,
                timeoutMs: 180_000,
            });
        } catch (error) {
            signal.throwIfAborted();
            throw installFailure(error, 'Hermes was installed but didn’t start. Try again.');
        }
    }

    async function waitForHermes(report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        if (!options.openLink) throw new InstallError('Download Hermes from its website, then try again.');
        await options.openLink(HERMES_DESKTOP_PAGE);
        report({ phase: 'installing', sentence: 'Set up Hermes in its own app. OR3 carries on by itself.' });
        const deadline = Date.now() + (hermes.handOverTimeoutMs ?? 60 * 60 * 1000);
        for (;;) {
            await options.onChanged?.();
            if (findOwnProgram(context, 'hermes')) return;
            if (Date.now() > deadline) throw new InstallError('OR3 is still waiting for Hermes. Finish its setup, then try again.');
            await new Promise((resolve) => setTimeout(resolve, hermes.pollMs ?? 3000));
            signal.throwIfAborted();
        }
    }

    async function install(plan: InstallPlan, report: Parameters<AgentInstaller['install']>[1], signal: AbortSignal) {
        signal.throwIfAborted();
        report({ phase: 'checking', sentence: 'Checking this computer.' });
        const found = inspect();
        if (!found || found.kind !== plan.kind || found.what !== plan.what) throw new InstallError(SENTENCES.changed);
        if (options.isAgentRunning?.('hermes')) throw new InstallError('Disconnect Hermes first, then try again.');
        if (plan.kind === 'hand_over') {
            await waitForHermes(report, signal);
            report({ phase: 'ready', sentence: 'Hermes is ready.', progress: 1 });
            return;
        }

        let staging: string | undefined;
        try {
            requireFreeSpace(context, source.downloadBytes + source.diskBytes);
            staging = path.join(root, `.staging-${randomBytes(6).toString('hex')}`);
            fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
            report({ phase: 'downloading', sentence: 'Getting the Hermes installer.', progress: 0 });
            const bytes = await (hermes.download ?? download)(source.scriptUrl, signal);
            if (createHash('sha256').update(bytes).digest('hex') !== source.scriptSha256) {
                throw new InstallError(SENTENCES.checksum);
            }
            const script = path.join(staging, 'install.sh');
            writeFileAtomic(script, bytes, 0o700);

            const before = state();
            const createdLauncher = before.incomplete
                ? !!before.createdLauncher
                : !fs.existsSync(path.join(binDir, 'hermes'));
            save({ incomplete: true, createdLauncher, needsSignIn: !signedIn() });
            await runStages(script, report, signal);
            report({ phase: 'installing', sentence: 'Checking that Hermes starts.' });
            await testStart(signal);
            save({ incomplete: false, createdLauncher, needsSignIn: !signedIn() });
        } catch (error) {
            withdrawLaunchers();
            signal.throwIfAborted();
            // A network failure from `fetch` or a full disk from anywhere lands here too.
            throw installFailure(error);
        } finally {
            if (staging) removeTree(staging);
        }
        await options.onChanged?.();
        report(
            signedIn()
                ? { phase: 'ready', sentence: 'Hermes is ready.', progress: 1 }
                : { phase: 'needs_sign_in', sentence: 'Hermes is installed. Sign in to start.', progress: 1 },
        );
    }

    async function signIn(report: (report: InstallReport) => void, signal: AbortSignal, profileId = 'default') {
        assertProfileId(profileId);
        const program = findOwnProgram(context, 'hermes');
        if (!program) throw new InstallError(SENTENCES.changed);
        const failed = 'Sign-in didn’t finish. Try again, or sign in from the Hermes app.';
        const run = (args: string[], timeoutMs: number) =>
            runProgram(program, ['-p', profileId, ...args], { cwd: homeDir, env: hermesEnv(), signal, timeoutMs });
        // With the port taken, Hermes falls back to typing a code, which OR3 can't show. Its output
        // only arrives when it ends, so look before starting it.
        if (!(await portFree(hermes.signInPort ?? SIGN_IN_PORT))) {
            throw new InstallError('Another sign-in is open on this computer. Finish it, then try again.');
        }
        report({ phase: 'needs_sign_in', sentence: 'Finish signing in to ChatGPT in your browser.' });
        try {
            // Its output holds the sign-in address, so none of it is kept or logged.
            const result = await run(['auth', 'add', 'openai-codex', '--browser', '--label', 'OR3'], 6 * 60_000);
            if (result.code !== 0) throw new InstallError(failed);
            const read = async (key: string) => {
                const got = await run(['config', 'get', key], 60_000);
                return got.code === 0 ? got.stdout.trim() : '';
            };
            // Only when no provider is chosen yet; a person's own choice stays.
            const provider = await read('model.provider');
            if (!provider || provider === 'auto') {
                const model = await read('model.default');
                const set = async (key: string, value: string) => {
                    if ((await run(['config', 'set', key, value], 60_000)).code !== 0) throw new InstallError(failed);
                };
                // A name like `vendor/model` is for other providers and ChatGPT would refuse it.
                if (!model || model.includes('/')) await set('model.default', source.signInModel);
                await set('model.provider', 'openai-codex');
            }
        } catch (error) {
            signal.throwIfAborted();
            throw installFailure(error, failed);
        }
        if (profileId === 'default') save({ ...state(), needsSignIn: false });
        await options.onChanged?.();
        report({ phase: 'ready', sentence: 'Hermes is ready.', progress: 1 });
    }

    return {
        agentKey: 'hermes',
        plan: async () => inspect(),
        install: exclusive(install),
        signIn,
        async recover() {
            if (!fs.existsSync(root)) return;
            if (state().incomplete) withdrawLaunchers();
            for (const entry of fs.readdirSync(root)) {
                if (entry.startsWith('.staging-')) removeTree(path.join(root, entry));
            }
        },
        async remove() {
            // Hermes is the person's agent now. Only OR3's own notes go.
            if (state().incomplete) withdrawLaunchers();
            removeTree(root);
            await options.onChanged?.();
        },
    };
}
