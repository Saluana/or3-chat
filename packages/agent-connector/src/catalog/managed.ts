/**
 * Where OR3 keeps what it installed itself, and what is there. Reads only; the installer in
 * `../install` is the only writer.
 */

import path from 'node:path';

import { nodeFsProbe } from './executables.ts';
import type { FsProbe } from './executables.ts';

export function managedAgentsDir(homeDir: string): string {
    return process.platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Application Support', 'OR3', 'agents')
        : path.join(homeDir, '.local', 'share', 'or3', 'agents');
}

/** Holds the small start scripts for OR3's own copies. It goes on the agent search path. */
export const managedBinDir = (homeDir: string): string => path.join(managedAgentsDir(homeDir), 'bin');

export const managedStateFile = (homeDir: string, agentKey: string): string =>
    path.join(managedAgentsDir(homeDir), agentKey, 'state.json');

export function readManagedState<T>(homeDir: string, agentKey: string, probe: FsProbe = nodeFsProbe): T | undefined {
    try {
        const value: unknown = JSON.parse(probe.readTextFile(managedStateFile(homeDir, agentKey)) ?? 'null');
        return value && typeof value === 'object' ? (value as T) : undefined;
    } catch {
        return undefined;
    }
}

/** One installed copy of the Codex adapter. */
export interface ManagedCodexCopy {
    /** Folder name under `agents/codex`. */
    dir: string;
    /** The adapter's version. */
    version: string;
    /** Set when only the adapter was installed and it uses a Codex that was already there. */
    codexPath?: string;
}

export interface ManagedCodexState {
    current?: ManagedCodexCopy;
    /** Kept until the current one has worked once. */
    previous?: ManagedCodexCopy;
    /** OR3 made Codex's empty folder. Removing OR3 takes it away again if it is still empty. */
    createdCodexHome?: boolean;
}

export interface ManagedHermesState {
    /** An install OR3 started and has not finished. */
    incomplete?: boolean;
    /** OR3 installed it and no sign-in has happened through OR3 yet. */
    needsSignIn?: boolean;
    /** The launcher did not exist before OR3 started, so an unfinished install may remove it. */
    createdLauncher?: boolean;
}

export const CODEX_ADAPTER_ENTRY = path.join('node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');

export function managedCodexDir(homeDir: string, copy: Pick<ManagedCodexCopy, 'dir'>): string {
    return path.join(managedAgentsDir(homeDir), 'codex', copy.dir);
}

/** The current copy, only when everything it needs to start is still on disk. */
export function managedCodex(homeDir: string, probe: FsProbe = nodeFsProbe): ManagedCodexCopy | undefined {
    const copy = readManagedState<ManagedCodexState>(homeDir, 'codex', probe)?.current;
    if (!copy || typeof copy.dir !== 'string' || !/^[\w.-]+$/.test(copy.dir) || typeof copy.version !== 'string') {
        return undefined;
    }
    const dir = managedCodexDir(homeDir, copy);
    const codex = copy.codexPath
        ? probe.isExecutable(copy.codexPath)
        : probe.isDirectory(path.join(dir, 'node_modules', '@openai', `codex-${process.platform}-${process.arch}`));
    return codex && probe.isFile(path.join(dir, CODEX_ADAPTER_ENTRY)) ? copy : undefined;
}
