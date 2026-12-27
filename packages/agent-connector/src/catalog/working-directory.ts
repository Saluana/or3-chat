/**
 * Working directory policy.
 *
 * The connector never inherits `process.cwd()` (wherever `npx` happened to run).
 * The default is a dedicated folder; anything else needs confirmation on the host.
 * A working directory is where an agent starts, not a sandbox.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentAdapterError } from '../adapters/types.ts';
import type { WorkingDirectoryPolicy } from '../adapters/types.ts';

export interface WorkingDirectoryEvaluation {
    path: string;
    isDefaultSafeDir: boolean;
    requiresHostConfirmation: boolean;
    accessExpanded: boolean;
    warningCopy: string;
}

export interface WorkingDirectoryOptions {
    homeDir?: string;
}

const NOT_A_SANDBOX =
    'This is where the agent starts. It is not a sandbox: the agent keeps whatever file, command and network access it already has.';

export function getDefaultWorkspaceDir(homeDir: string = os.homedir()): string {
    return path.join(homeDir, '.or3', 'agent-workspace');
}

/** Resolve symlinks for the part of the path that exists, without creating anything. */
function canonicalPath(target: string): string {
    const missing: string[] = [];
    let current = path.resolve(target);
    for (;;) {
        try {
            return path.join(fs.realpathSync.native(current), ...missing);
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return path.join(current, ...missing);
            missing.unshift(path.basename(current));
            current = parent;
        }
    }
}

export function isWithinDirectory(child: string, parent: string): boolean {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function expandRequestedPath(requested: string, homeDir: string): string {
    const expanded =
        requested === '~' ? homeDir : requested.startsWith('~/') ? path.join(homeDir, requested.slice(2)) : requested;
    // Relative paths would silently resolve against process.cwd().
    if (!path.isAbsolute(expanded) || expanded.includes('\0')) {
        throw new AgentAdapterError('unconfirmed_working_directory', 'Choose a full folder path.');
    }
    return canonicalPath(expanded);
}

function defaultDirCanonical(homeDir: string): string {
    // Canonicalize home only: a symlinked ~/.or3 must not count as the safe folder.
    return path.join(canonicalPath(homeDir), '.or3', 'agent-workspace');
}

/**
 * Folders no confirmation can open: the whole disk, anything holding the home folder,
 * and OR3's own data. The same folder can have several names (macOS firmlinks), so
 * ancestors are compared by identity as well as by path.
 */
function isRefusedDirectory(target: string, homeDir: string): boolean {
    const home = canonicalPath(homeDir);
    if (isWithinDirectory(home, target) || isWithinDirectory(target, path.join(home, '.or3'))) return true;
    const id = fs.statSync(target);
    for (let current = home; ; current = path.dirname(current)) {
        const parent = fs.statSync(current, { throwIfNoEntry: false });
        if (parent && parent.ino === id.ino && parent.dev === id.dev) return true;
        if (path.dirname(current) === current) break;
    }
    return path.parse(home).root === '/' && fs.existsSync(path.join(target, home));
}

/** A folder the person picked in a host dialog or typed into the connector's own command. */
export function confirmPickedDirectory(requested: string, options: WorkingDirectoryOptions = {}): WorkingDirectoryPolicy {
    const policy = createWorkingDirectoryPolicy(evaluateWorkingDirectory(requested, undefined, options), {
        hostConfirmed: true,
    });
    prepareWorkingDirectory(policy, options);
    return policy;
}

export function evaluateWorkingDirectory(
    requestedPath?: string,
    existingConfirmedPath?: string,
    options: WorkingDirectoryOptions = {},
): WorkingDirectoryEvaluation {
    const homeDir = options.homeDir ?? os.homedir();
    const safeDir = defaultDirCanonical(homeDir);
    const target = requestedPath ? expandRequestedPath(requestedPath, homeDir) : safeDir;
    const existing = existingConfirmedPath ? expandRequestedPath(existingConfirmedPath, homeDir) : undefined;
    const isDefaultSafeDir = target === safeDir;

    const broadensExisting = existing !== undefined && existing !== target && isWithinDirectory(existing, target);
    const coveredByExisting = existing !== undefined && isWithinDirectory(target, existing);
    const accessExpanded = broadensExisting || (!coveredByExisting && !isDefaultSafeDir);
    const requiresHostConfirmation = accessExpanded;

    let warningCopy: string;
    if (isWithinDirectory(canonicalPath(homeDir), target)) {
        warningCopy = `This folder contains your whole home folder, including keys, credentials and personal files. ${NOT_A_SANDBOX}`;
    } else if (broadensExisting) {
        warningCopy = `This is a parent of the folder you approved before, so the agent would see more. ${NOT_A_SANDBOX}`;
    } else if (requiresHostConfirmation) {
        warningCopy = `The agent will start in ${target} and can work with the files in it. ${NOT_A_SANDBOX}`;
    } else if (isDefaultSafeDir) {
        warningCopy = `The agent starts in a dedicated OR3 folder. ${NOT_A_SANDBOX}`;
    } else {
        warningCopy = `This folder is inside one you already approved. ${NOT_A_SANDBOX}`;
    }

    return { path: target, isDefaultSafeDir, requiresHostConfirmation, accessExpanded, warningCopy };
}

export function createWorkingDirectoryPolicy(
    evaluation: WorkingDirectoryEvaluation,
    confirmation: { hostConfirmed?: boolean; now?: number } = {},
): WorkingDirectoryPolicy {
    const hostConfirmed = confirmation.hostConfirmed === true;
    if (evaluation.requiresHostConfirmation && !hostConfirmed) {
        throw new AgentAdapterError(
            'unconfirmed_working_directory',
            'Confirm this folder on the computer before the agent can use it.',
        );
    }
    return {
        path: evaluation.path,
        isDefaultSafeDir: evaluation.isDefaultSafeDir,
        hostConfirmed,
        ...(hostConfirmed ? { confirmedAt: confirmation.now ?? Date.now() } : {}),
        accessScopeLabel: evaluation.isDefaultSafeDir
            ? 'Dedicated OR3 workspace'
            : `Project folder: ${evaluation.path}`,
    };
}

/**
 * Check a policy right before launching. Creates only the dedicated default
 * folder; a user's project folder is never created or modified.
 */
export function prepareWorkingDirectory(
    policy: WorkingDirectoryPolicy | null | undefined,
    options: WorkingDirectoryOptions = {},
): string {
    const homeDir = options.homeDir ?? os.homedir();
    const reject = (message: string): never => {
        throw new AgentAdapterError('unconfirmed_working_directory', message);
    };
    if (!policy || typeof policy.path !== 'string' || !path.isAbsolute(policy.path)) {
        return reject('A confirmed working folder is required.');
    }

    // Recomputed here: the policy's own isDefaultSafeDir flag is not trusted.
    const isDefault = canonicalPath(policy.path) === defaultDirCanonical(homeDir);
    if (!isDefault && !(policy.hostConfirmed === true && Number.isFinite(policy.confirmedAt))) {
        return reject('Confirm this folder on the computer before the agent can use it.');
    }
    if (isDefault) fs.mkdirSync(policy.path, { recursive: true, mode: 0o700 });

    let real: string;
    try {
        real = fs.realpathSync.native(policy.path);
        if (!fs.statSync(real).isDirectory()) return reject('The working folder is not a folder.');
    } catch (error) {
        if (error instanceof AgentAdapterError) throw error;
        return reject('The confirmed working folder no longer exists.');
    }
    const expected = isDefault ? defaultDirCanonical(homeDir) : path.resolve(policy.path);
    if (real !== expected) {
        return reject('The working folder now points somewhere else. Confirm it again.');
    }
    if (!isDefault && isRefusedDirectory(real, homeDir)) {
        throw new AgentAdapterError('folder_refused', 'Choose a project folder, not a home folder or a whole disk.');
    }
    return real;
}
