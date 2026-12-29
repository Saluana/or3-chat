/** What every installer is given, and the sentences people see when something goes wrong. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { managedAgentsDir, managedBinDir } from '../catalog/managed.ts';
import { findExecutable, safePathEntries } from '../catalog/executables.ts';
import { InstallError } from '../../../agent-link/src/contract/index.ts';

export interface InstallerOptions {
    /** Defaults to `process.env`. `PATH` should already be the agent search path. */
    env?: Record<string, string | undefined>;
    homeDir?: string;
    /** The Node that runs the connector and OR3's own agents. */
    nodePath?: string;
    /** `npm-cli.js`. The Mac app passes the one it bundles. */
    npmCliPath?: string;
    /** The `@or3/openclaw` folder the app ships. */
    openclawPackageDir?: string;
    /** The Mac shell can install the signed OpenClaw app and open it for setup. */
    installOpenClawApp?: boolean;
    /** The signed Mac bundle's dependency lock for Macs that cannot run OpenClaw.app. */
    openClawRuntimeLock?: string;
    /** Open an https page in the person's browser, for an agent's own installer. */
    openLink?: (url: string) => Promise<void>;
    /** True while the connector has this agent's program running. */
    isAgentRunning?: (agentKey: string) => boolean;
    /** Something was installed or removed: the search path and catalog should be read again. */
    onChanged?: () => void | Promise<void>;
    /** Free bytes on the disk that holds `directory`. Replaced in tests. */
    freeBytes?: (directory: string) => number;
}

export interface Context {
    env: Record<string, string | undefined>;
    homeDir: string;
    agentsDir: string;
    nodePath: string;
    options: InstallerOptions;
}

export function installContext(options: InstallerOptions): Context {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
    return { env, homeDir, agentsDir: managedAgentsDir(homeDir), nodePath: options.nodePath ?? process.execPath, options };
}

/** A program on the person's own path, never one of OR3's start scripts. */
export function findOwnProgram(context: Context, name: string): string | undefined {
    const managed = managedBinDir(context.homeDir);
    const own = safePathEntries(context.env.PATH ?? '').filter((entry) => entry !== managed);
    return findExecutable(name, own.join(path.delimiter));
}

/** Variables every installer child needs. Nothing else is inherited, so no keys or npm settings leak in. */
export function childEnv(context: Context, extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    const inherited = [
        'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR',
        'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
    ];
    for (const name of inherited) {
        const value = context.env[name];
        if (value !== undefined) env[name] = value;
    }
    env.HOME = context.homeDir;
    env.PATH = [...safePathEntries(context.env.PATH ?? ''), path.dirname(context.nodePath), '/usr/bin', '/bin'].join(
        path.delimiter,
    );
    return { ...env, ...extra };
}

export const SENTENCES = {
    failed: "The install didn't finish. Try again.",
    disk: "There isn't enough free space on this computer. Free up some space and try again.",
    permission: "OR3 isn't allowed to write where it needs to. Check the folder's permissions and try again.",
    network: "OR3 couldn't reach the download. Check your internet connection and try again.",
    checksum: "The download didn't match what OR3 expected, so nothing was installed. Try again.",
    changed: 'Something changed on this computer. Try again.',
} as const;

/** Choose a sentence from an error or a program's error output. */
export function installFailure(problem: unknown, fallback: string = SENTENCES.failed): InstallError {
    if (problem instanceof InstallError) return problem;
    const code = (problem as NodeJS.ErrnoException | undefined)?.code ?? '';
    const cause = (problem as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code ?? '';
    const text = `${code} ${cause} ${problem instanceof Error ? problem.message : String(problem ?? '')}`;
    const sentence = /EINTEGRITY|integrity checksum failed|digest mismatch/i.test(text)
        ? SENTENCES.checksum
        : /ENOSPC|no space left|disk full/i.test(text)
          ? SENTENCES.disk
          : /EACCES|EPERM|EROFS|permission denied|operation not permitted/i.test(text)
            ? SENTENCES.permission
            : /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR|fetch failed|network|could not resolve|failed to download|unable to access|TAR_BAD_ARCHIVE|unexpected end|premature close/i.test(
                    text,
                )
              ? SENTENCES.network
              : fallback;
    return new InstallError(sentence);
}

export function requireFreeSpace(context: Context, neededBytes: number): void {
    fs.mkdirSync(context.agentsDir, { recursive: true, mode: 0o700 });
    const free =
        context.options.freeBytes?.(context.agentsDir) ??
        (() => {
            const stats = fs.statfsSync(context.agentsDir);
            return stats.bavail * stats.bsize;
        })();
    if (free < neededBytes) throw new InstallError(SENTENCES.disk);
}

/** `fn` for one job at a time: a second caller is told so rather than racing the first. */
export function exclusive<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
    let running = false;
    return async (...args) => {
        if (running) throw new InstallError('This is already being installed. Wait for it to finish.');
        running = true;
        try {
            await fn(...args);
        } finally {
            running = false;
        }
    };
}
