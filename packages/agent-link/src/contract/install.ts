/**
 * Installing agents. The connector owns the list, the confirmation and the state. An installer only
 * says what it will do, does it, and reports.
 */
import { hasShape, isBoolean, isId, isOneOf, isText, isCount } from './check.ts';

export type InstallPhase = 'checking' | 'downloading' | 'installing' | 'needs_sign_in' | 'ready' | 'failed';

export interface InstallReport {
    phase: InstallPhase;
    /** One plain sentence for the person. For `failed`: what happened and what to do. Never output or an error code. */
    sentence: string;
    /** 0 to 1, only when it is really known. */
    progress?: number;
}
export interface InstallState extends InstallReport {
    agentKey: string;
    /** False for a step that must finish, such as switching versions. */
    canCancel: boolean;
}

/** What the macOS dialog says before anything is changed: what, from whom, how large. */
export interface InstallPlan {
    agentKey: string;
    /** `hand_over` opens the agent's own installer and continues when it is ready. */
    kind: 'install' | 'add_adapter' | 'add_plugin' | 'update' | 'hand_over';
    /** "Codex 1.2.3 and the OR3 adapter" */
    what: string;
    /** "OpenAI" */
    from: string;
    downloadBytes?: number;
    diskBytes?: number;
    /** Anything else worth agreeing to, such as "OpenClaw’s gateway restarts." */
    note?: string;
}

export interface AgentInstaller {
    readonly agentKey: string;
    /** Looks only. Changes nothing. Undefined when there is nothing to install. */
    plan(signal: AbortSignal): Promise<InstallPlan | undefined>;
    /**
     * Runs only after the person agreed to this plan. Resolves after reporting `ready` or `needs_sign_in`.
     * Rejecting, or an abort, leaves nothing half switched on, and running it again continues.
     * Reject with an `InstallError` to choose the sentence.
     */
    install(plan: InstallPlan, report: (report: InstallReport & { canCancel?: boolean }) => void, signal: AbortSignal): Promise<void>;
    /** Removes only what OR3 put in its own folder. */
    remove?(): Promise<void>;
}

/** `message` is shown to the person as it is. */
export class InstallError extends Error {
    constructor(sentence: string) {
        super(sentence);
        this.name = 'InstallError';
    }
}

export const isInstallState = (value: unknown): value is InstallState =>
    hasShape(value, {
        agentKey: isId,
        phase: isOneOf('checking', 'downloading', 'installing', 'needs_sign_in', 'ready', 'failed'),
        sentence: isText(300),
        canCancel: isBoolean,
    }, { progress: (part): part is number => typeof part === 'number' && part >= 0 && part <= 1 });
export const isInstallPlan = (value: unknown): value is InstallPlan =>
    hasShape(value, {
        agentKey: isId,
        kind: isOneOf('install', 'add_adapter', 'add_plugin', 'update', 'hand_over'),
        what: isText(200),
        from: isText(100),
    }, { downloadBytes: isCount, diskBytes: isCount, note: isText(300) });
